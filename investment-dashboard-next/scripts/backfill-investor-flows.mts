/**
 * 🌊 投資部門別売買状況の過去分バックフィル (Wayback Machine 経由)
 *
 *   npx tsx scripts/backfill-investor-flows.mts [fromYYYY] [delayMs]
 *
 * JPXサイトには直近6週分しか残らないが、Wayback Machine に index.html の
 * スナップショットが2022年から残っており、各スナップショットに当時の
 * 週次ファイルへのリンクが写っている。1ファイルに2週分入っているので、
 * 月1スナップショット×6ファイルでもほぼ全週を復元できる。
 *
 * 出力: BQ cavka.investor_flows (WRITE_TRUNCATE — 初回構築用。以後は cron が追記)
 * 礼儀: archive.org へは既定1200msあけて直列アクセス。
 */

import { writeFileSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BigQuery } from "@google-cloud/bigquery";
import { parseInvestorXls, dedupeFlows, FLOW_SCHEMA, type FlowRow } from "../src/lib/investor-flows";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

const FROM_YEAR = Number(process.argv[2] ?? 2022);
const DELAY = Number(process.argv[3] ?? 1200);
const UA = { "User-Agent": "Mozilla/5.0 (compatible; CavkaResearch/1.0; personal use)" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PAGE = "jpx.co.jp/markets/statistics-equities/investor-type/index.html";

// ── 1. スナップショット一覧 (週単位に集約 = 取りこぼしと重複のバランス) ──
const cdxUrl = `https://web.archive.org/cdx/search/cdx?url=${PAGE}&from=${FROM_YEAR}&to=2026&output=json&filter=statuscode:200&collapse=timestamp:8`;
let cdx: string[][] = [];
for (let a = 0; a < 4; a++) {
  const res = await fetch(cdxUrl, { headers: UA });
  const text = await res.text();
  if (res.ok && text.trimStart().startsWith("[")) { cdx = JSON.parse(text); break; }
  console.log(`  CDX 再試行 ${a + 1} (status=${res.status})`);
  await sleep(3000 * (a + 1));
}
if (cdx.length === 0) { console.error("CDX API から一覧を取得できませんでした"); process.exit(1); }
const snaps = cdx.slice(1).map((r) => r[1]);
console.log(`🌊 投資部門別バックフィル  スナップショット ${snaps.length}件 (${FROM_YEAR}〜)  間隔${DELAY}ms`);

// ── 2. 各スナップショットから週次valファイルのURLを収集 ──
// wayURL (スナップショット時刻のURL) と origURL (JPX上の元URL) を両方持つ。
// 元URLは、失敗時に「そのファイル自体がいつ保存されたか」をCDXで引き直すのに使う。
interface FileRef { way: string; orig: string }
const fileUrls = new Map<string, FileRef>();
let snapDone = 0, snapFail = 0;
for (const ts of snaps) {
  try {
    const res = await fetch(`https://web.archive.org/web/${ts}id_/https://www.${PAGE}`, { headers: UA });
    if (!res.ok) { snapFail++; continue; }
    const html = await res.text();
    for (const m of html.matchAll(/href="([^"]*stock_val_1_(\d{6})\.xls)"/g)) {
      // id_ 付きスナップショットでは href が元パスのまま残る
      const rel = m[1].replace(/^https?:\/\/web\.archive\.org\/web\/\d+[a-z_]*\//, "").replace(/^https?:\/\/[^/]*jpx\.co\.jp/, "");
      const orig = rel.startsWith("http") ? rel : `https://www.jpx.co.jp${rel.startsWith("/") ? rel : "/" + rel}`;
      fileUrls.set(`stock_val_1_${m[2]}.xls`, { way: `https://web.archive.org/web/${ts}id_/${orig}`, orig });
    }
    snapDone++;
  } catch { snapFail++; }
  process.stdout.write(`\r  スナップショット走査 ${snapDone + snapFail}/${snaps.length}  発見ファイル ${fileUrls.size}件   `);
  await sleep(DELAY);
}
console.log("");

// 現行サイトの直近ファイルも加える (Wayback未反映の最新週)
try {
  const res = await fetch(`https://www.${PAGE}`, { headers: UA });
  const html = await res.text();
  for (const m of html.matchAll(/href="([^"]*stock_val_1_(\d{6})\.xls)"/g)) {
    const orig = `https://www.jpx.co.jp${m[1]}`;
    fileUrls.set(`stock_val_1_${m[2]}.xls`, { way: orig, orig });
  }
} catch { /* 現行サイトが落ちていてもWayback分で続行 */ }
// ── 2b. 決定打: att配下にアーカイブされた stock_val_1_*.xls を CDX で直接列挙 ──
// indexスナップショット経由では「その日リンクされていたファイル」しか見えないが、
// こちらは「Waybackが保存したファイルすべて」が出る。
try {
  const u = `https://web.archive.org/cdx/search/cdx?url=jpx.co.jp/markets/statistics-equities/investor-type/*&output=json&filter=statuscode:200&collapse=urlkey&limit=5000`;
  const res = await fetch(u, { headers: UA });
  const text = await res.text();
  if (res.ok && text.trimStart().startsWith("[")) {
    const j = JSON.parse(text) as string[][];
    let added = 0;
    for (const row of j.slice(1)) {
      const [, ts, original] = row;
      const m = original?.match(/stock_val_1_(\d{6})\.xls/);
      if (!m) continue;
      const name = `stock_val_1_${m[1]}.xls`;
      const orig = original.replace(/^http:/, "https:");
      // 直接保存されたファイルはこちらを優先 (時刻がファイル自身のもの)
      fileUrls.set(name, { way: `https://web.archive.org/web/${ts}id_/${orig}`, orig });
      added++;
    }
    console.log(`  CDX直接列挙: ${added}件のvalファイルを発見`);
  } else {
    console.log(`  CDX直接列挙は失敗 (status=${res.status}) — スナップショット分のみで続行`);
  }
} catch (e) { console.log(`  CDX直接列挙エラー: ${(e as Error).message}`); }

console.log(`  対象ファイル合計 ${fileUrls.size}件`);

// ── 3. ファイルを取得してパース ──
// 第1候補 (indexスナップショットと同時刻) が404のとき、
// 【ファイルURL自体のCDX検索】でそのファイルが保存された時刻を引き直す。
// indexページとファイル本体は別々の時刻にクロールされるため、これで拾える率が大きく上がる。
async function fetchXls(url: string): Promise<Buffer | null> {
  const res = await fetch(url, { headers: UA });
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 5000 || buf.slice(0, 5).toString().includes("<")) return null;   // HTMLエラーページ
  return buf;
}

async function cdxLookup(orig: string): Promise<string | null> {
  try {
    const u = `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(orig)}&output=json&filter=statuscode:200&limit=3`;
    const res = await fetch(u, { headers: UA });
    const text = await res.text();
    if (!res.ok || !text.trimStart().startsWith("[")) return null;
    const j = JSON.parse(text) as string[][];
    return j.length > 1 ? j[1][1] : null;
  } catch { return null; }
}

const all: FlowRow[] = [];
let ok = 0, okViaCdx = 0, fail = 0;
const names = [...fileUrls.keys()].sort();
for (const name of names) {
  const ref = fileUrls.get(name)!;
  try {
    let buf = await fetchXls(ref.way);
    if (!buf && ref.way !== ref.orig) {
      await sleep(DELAY);
      const ts = await cdxLookup(ref.orig);
      if (ts) {
        await sleep(DELAY);
        buf = await fetchXls(`https://web.archive.org/web/${ts}id_/${ref.orig}`);
        if (buf) okViaCdx++;
      }
    }
    if (!buf) throw new Error("スナップショットに保存なし");
    const rows = parseInvestorXls(buf, name);
    if (rows.length === 0) throw new Error("0行 (形式が違う?)");
    all.push(...rows);
    ok++;
  } catch (e) {
    fail++;
    console.log(`\n  ⚠ ${name}: ${(e as Error).message}`);
  }
  process.stdout.write(`\r  取得 ${ok + fail}/${names.length}  成功${ok} (うちCDX救済${okViaCdx}) 失敗${fail}  累計${all.length}行   `);
  await sleep(ref.way.includes("web.archive.org") ? DELAY : 400);
}
console.log("");

const rows = dedupeFlows(all).sort((a, b) => a.weekEnd.localeCompare(b.weekEnd));
const weeks = [...new Set(rows.map((r) => r.weekEnd))];
console.log(`  重複排除後 ${rows.length}行 / ${weeks.length}週 (${weeks[0]} 〜 ${weeks[weeks.length - 1]})`);

// 週の連続性チェック (欠測の見える化 — 黙って穴を残さない)
const gaps: string[] = [];
for (let i = 1; i < weeks.length; i++) {
  const d = (new Date(weeks[i]).getTime() - new Date(weeks[i - 1]).getTime()) / 86400000;
  if (d > 10) gaps.push(`${weeks[i - 1]} → ${weeks[i]} (${Math.round(d)}日)`);
}
console.log(gaps.length ? `  ⚠ 週の欠け ${gaps.length}箇所: ${gaps.slice(0, 8).join(" / ")}${gaps.length > 8 ? " …" : ""}` : "  欠測なし (全週連続)");

// ── 4. BQ へ (初回構築なので作り直し) ──
const tmp = join(tmpdir(), `flows-${Date.now()}.ndjson`);
writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join("\n"), "utf-8");
try {
  await bq.query(`DROP TABLE IF EXISTS \`${BQ_PROJECT}.cavka.investor_flows\``);
  await bq.dataset("cavka").table("investor_flows").load(tmp, {
    sourceFormat: "NEWLINE_DELIMITED_JSON",
    writeDisposition: "WRITE_TRUNCATE", createDisposition: "CREATE_IF_NEEDED",
    schema: { fields: FLOW_SCHEMA },
    timePartitioning: { type: "DAY", field: "weekEnd" },
  });
} finally { try { unlinkSync(tmp); } catch {} }
console.log(`✅ BQ cavka.investor_flows に ${rows.length}行を保存`);
