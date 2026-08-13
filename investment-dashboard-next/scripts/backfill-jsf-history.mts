/**
 * 🏦 日証金 貸借残高の過去分バックフィル (B: 3年分を取りに行く)
 *
 *   npx tsx scripts/backfill-jsf-history.mts [fromYYYY-MM-DD] [toYYYY-MM-DD] [delayMs]
 *
 *   例: npx tsx scripts/backfill-jsf-history.mts 2023-09-01 2026-08-12
 *
 * 仕組み (2026-08-13 に解析):
 *   taisyaku.jp の銘柄検索は POST /app/stock/search でセッションに検索条件を保存し、
 *   GET /app/stock/csv がその結果をCSVで返す。
 *   ★ 決め手は検索条件のフィールド名:
 *       kjnYmdFrom/To = 決算日(基準日) ← 権利確定日。これで絞ると数銘柄しか返らない
 *       mkYmd         = 申込日(売買約定日) ← 【これが観測日】。1日指定で全銘柄が返る
 *   よって「1リクエスト = 1営業日 × 全銘柄」で集められる。
 *
 * ⚠ CSVには観測日の列が無い。日付は【こちらが指定した mkYmd】で確定する。
 *   行の順番から推測しない (欠測が1日あるだけで全部ずれるため)。
 *
 * ⚠ 相手はデータ提供サイトであって我々のためのAPIではない。
 *   既定で1.5秒あけて順番に叩く。並列化はしない。
 *
 * ⚠ 利用範囲: taisyaku.jp のコンテンツは著作権で保護され、私的利用の範囲を超える
 *   利用 (第三者への提供・公開・再配布) は禁止されている。個人の分析用途に限ること。
 *
 * 冪等: 同じ日付は削除してから入れ直す。中断しても再開できる (既存日はスキップ)。
 * 出力: BQ cavka.jsf_history (date パーティション)
 */

import { writeFileSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BigQuery } from "@google-cloud/bigquery";
import { parseCsvLine } from "../src/lib/jsf-balance";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const TABLE = "jsf_history";
const BASE = "https://www.taisyaku.jp";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const from = process.argv[2] ?? "2023-09-01";
const to = process.argv[3] ?? new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
const DELAY_MS = Number(process.argv[4] ?? 1500);

const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SCHEMA = [
  { name: "date", type: "DATE" },            // 申込日 (= 我々が指定した mkYmd)
  { name: "ticker", type: "STRING" }, { name: "name", type: "STRING" },
  { name: "market", type: "STRING" },        // 市場区分
  { name: "loanType", type: "STRING" },      // 貸借 / 貸借融資
  { name: "recordDate", type: "DATE" },      // 決算日(基準日)
  { name: "restriction", type: "STRING" },   // 制限措置等
  { name: "loanBalance", type: "INTEGER" },  // 融資残高(株) = 買い方
  { name: "lendBalance", type: "INTEGER" },  // 貸株残高(株) = 売り方
  { name: "netBalance", type: "INTEGER" },
  { name: "maxRate", type: "FLOAT" }, { name: "minRate", type: "FLOAT" },
  { name: "premiumRate", type: "FLOAT" },        // 品貸料率 (逆日歩)
  { name: "premiumAnnualPct", type: "FLOAT" },
  { name: "bidRank", type: "STRING" },           // 応札ランク
  { name: "ratio", type: "FLOAT" },              // 貸借倍率
];

interface HRow {
  date: string; ticker: string; name: string; market: string; loanType: string;
  recordDate: string | null; restriction: string;
  loanBalance: number | null; lendBalance: number | null; netBalance: number | null;
  maxRate: number | null; minRate: number | null;
  premiumRate: number | null; premiumAnnualPct: number | null;
  bidRank: string; ratio: number | null;
}

const num = (s: string | undefined): number | null => {
  const t = (s ?? "").replace(/[",\s]/g, "");
  if (t === "" || t === "-") return null;
  const v = Number(t);
  return isFinite(v) ? v : null;
};
const clean = (s: string | undefined) => (s ?? "").replace(/"/g, "").trim();
/** "20260930" → "2026-09-30" */
const ymd8 = (s: string): string | null => {
  const t = clean(s);
  return /^\d{8}$/.test(t) ? `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}` : null;
};

// ── セッション (CodeIgniter の CSRF: Cookie + hidden input) ──
let cookie = "";
let csrf = "";

function mergeCookies(setCookie: string[] | string | null) {
  if (!setCookie) return;
  const arr = Array.isArray(setCookie) ? setCookie : [setCookie];
  const jar = new Map(cookie.split("; ").filter(Boolean).map((c) => {
    const i = c.indexOf("="); return [c.slice(0, i), c.slice(i + 1)] as [string, string];
  }));
  for (const sc of arr) {
    const first = sc.split(";")[0];
    const i = first.indexOf("=");
    if (i > 0) jar.set(first.slice(0, i).trim(), first.slice(i + 1).trim());
  }
  cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function refreshSession() {
  const res = await fetch(`${BASE}/app/stock`, { headers: { "User-Agent": UA } });
  mergeCookies(res.headers.getSetCookie?.() ?? res.headers.get("set-cookie"));
  const html = await res.text();
  const m = html.match(/name="csrf_test_name"\s+value="([^"]+)"/);
  if (!m) throw new Error("CSRFトークンが取得できません (サイト構造が変わった可能性)");
  csrf = m[1];
}

/** 1営業日ぶんの全銘柄を取る。土日祝や休配日は空で返る。 */
async function fetchDay(date: string): Promise<HRow[]> {
  const jp = date.replace(/-/g, "/");
  const body = new URLSearchParams();
  body.append("csrf_test_name", csrf);
  body.append("mgrCd[]", "");
  body.append("mgrMei", "");
  body.append("mkYmd", jp);          // ★ 申込日 = 観測日
  body.append("kjnYmdFrom", "");
  body.append("kjnYmdTo", "");
  body.append("submit", "");

  const sres = await fetch(`${BASE}/app/stock/search`, {
    method: "POST", redirect: "manual",
    headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
    body,
  });
  mergeCookies(sres.headers.getSetCookie?.() ?? sres.headers.get("set-cookie"));
  const shtml = await sres.text().catch(() => "");
  const m = shtml.match(/name="csrf_test_name"\s+value="([^"]+)"/);
  if (m) csrf = m[1];   // CodeIgniter はトークンを毎回まわす

  const cres = await fetch(`${BASE}/app/stock/csv`, { headers: { "User-Agent": UA, Cookie: cookie } });
  if (!cres.ok) throw new Error(`CSV取得失敗 ${cres.status}`);
  const text = new TextDecoder("shift_jis").decode(await cres.arrayBuffer());
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];

  const header = parseCsvLine(lines[0]).map((h) => h.replace(/"/g, ""));
  const col = (n: string) => header.findIndex((h) => h === n);
  const I = {
    cd: col("銘柄コード"), nm: col("銘柄名"), mk: col("市場区分"), lt: col("貸借区分"),
    kj: col("基準日"), rs: col("制限措置等"),
    loan: col("融資残高（株）"), lend: col("貸株残高（株）"), net: col("差引残高（株）"),
    mx: col("最高料率（円）"), mn: col("最低料率（円）"),
    pr: col("品貸料率（円）"), pa: col("品貸料率（年率換算/％）"), br: col("応札ランク"),
  };
  if (I.cd < 0 || I.loan < 0) throw new Error(`CSVの列が想定と違います: ${header.slice(0, 8).join(",")}`);

  const out: HRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const f = parseCsvLine(lines[i]);
    const ticker = clean(f[I.cd]);
    if (!ticker) continue;
    const loanBalance = num(f[I.loan]);
    const lendBalance = num(f[I.lend]);
    out.push({
      date, ticker, name: clean(f[I.nm]), market: clean(f[I.mk]), loanType: clean(f[I.lt]),
      recordDate: ymd8(f[I.kj] ?? ""), restriction: clean(f[I.rs]),
      loanBalance, lendBalance, netBalance: num(f[I.net]),
      maxRate: num(f[I.mx]), minRate: num(f[I.mn]),
      premiumRate: num(f[I.pr]), premiumAnnualPct: num(f[I.pa]),
      bidRank: clean(f[I.br]),
      ratio: loanBalance != null && lendBalance != null && lendBalance > 0
        ? Math.round((loanBalance / lendBalance) * 100) / 100 : null,
    });
  }
  return out;
}

// ── 対象日 (平日のみ。祝日は空が返るので結果で判断する) ──
const days: string[] = [];
for (let d = new Date(from + "T00:00:00Z"); d <= new Date(to + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 1)) {
  const w = d.getUTCDay();
  if (w !== 0 && w !== 6) days.push(d.toISOString().slice(0, 10));
}
console.log(`🏦 日証金バックフィル ${from} 〜 ${to}  対象 ${days.length}営業日  間隔${DELAY_MS}ms`);
console.log(`   想定所要: 約${Math.round(days.length * (DELAY_MS + 700) / 60000)}分\n`);

// 既に入っている日はスキップ (中断しても再開できる)
// exists() は [boolean] を返す。配列は常に真なので、必ず中身を取り出して判定する。
const [tableExists] = await bq.dataset("cavka").table(TABLE).exists();
const existing = tableExists
  ? (await bq.query(`SELECT FORMAT_DATE('%Y-%m-%d', date) AS d FROM \`${BQ_PROJECT}.cavka.${TABLE}\` GROUP BY d`))[0]
  : [];
const done = new Set((existing as { d: string }[]).map((r) => r.d));
if (done.size) console.log(`   取得済み ${done.size}日をスキップします\n`);

await refreshSession();

let buffer: HRow[] = [];
let ok = 0, empty = 0, failed = 0;
const flush = async () => {
  if (buffer.length === 0) return;
  const ds = [...new Set(buffer.map((r) => r.date))];
  const [ex] = await bq.dataset("cavka").table(TABLE).exists();
  if (ex) {
    await bq.query(`DELETE FROM \`${BQ_PROJECT}.cavka.${TABLE}\` WHERE date IN (${ds.map((d) => `DATE('${d}')`).join(",")})`);
  }
  const tmp = join(tmpdir(), `jsfh-${Date.now()}.ndjson`);
  writeFileSync(tmp, buffer.map((r) => JSON.stringify(r)).join("\n"), "utf-8");
  try {
    await bq.dataset("cavka").table(TABLE).load(tmp, {
      sourceFormat: "NEWLINE_DELIMITED_JSON",
      writeDisposition: "WRITE_APPEND", createDisposition: "CREATE_IF_NEEDED",
      schema: { fields: SCHEMA }, timePartitioning: { type: "DAY", field: "date" },
    });
  } finally { try { unlinkSync(tmp); } catch {} }
  console.log(`   💾 ${ds.length}日分 / ${buffer.length.toLocaleString()}行を保存`);
  buffer = [];
};

for (let i = 0; i < days.length; i++) {
  const d = days[i];
  if (done.has(d)) continue;
  try {
    const rows = await fetchDay(d);
    if (rows.length === 0) { empty++; }
    else { buffer.push(...rows); ok++; }
    if ((i + 1) % 10 === 0 || i === days.length - 1) {
      process.stdout.write(`\r   ${i + 1}/${days.length}  取得${ok} 休場${empty} 失敗${failed}   `);
    }
    if (buffer.length >= 60000) { console.log(""); await flush(); }
  } catch (e) {
    failed++;
    console.log(`\n   ⚠ ${d}: ${(e as Error).message} — セッションを取り直して続行`);
    try { await refreshSession(); } catch {}
  }
  await sleep(DELAY_MS);
}
console.log("");
await flush();
console.log(`\n✅ 完了: 取得${ok}日 / 休場${empty}日 / 失敗${failed}日 → BQ cavka.${TABLE}`);
