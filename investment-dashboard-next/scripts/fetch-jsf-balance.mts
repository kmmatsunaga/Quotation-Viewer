/**
 * 🏦 日証金 貸借取引残高の日次取り込み (A: 今日から貯める)
 *
 *   npx tsx scripts/fetch-jsf-balance.mts [--dry]
 *
 * 日本証券金融が公開している全銘柄の日次CSV (https://www.taisyaku.jp/data/zandaka.csv)
 * を取り込む。約4,700銘柄 / 850KB / Shift-JIS。
 *
 * これは【信用取引残高そのものではなく、制度信用のうち日証金を通る貸借取引の残高】。
 * 個人の建玉全体の一部だが、日次で全銘柄が無料で取れる唯一のデータであり、
 * 「買い方の建玉がどれだけ溜まっているか」の代理としては十分な粒度がある。
 *
 * ⚠ 配布されるのは【当日分のスナップショット1枚だけ】。日付付きURLは存在しない
 *   (2026-08-13 に確認済み)。つまり毎日走らせないと過去は永久に取れない。
 *   これが「今日から貯める」しかない理由。
 *
 * 冪等: 同じ申込日のデータは削除してから入れ直すので、何度実行しても壊れない。
 * 出力: BQ cavka.jsf_balance (date パーティション)
 */

import { writeFileSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BigQuery } from "@google-cloud/bigquery";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const CSV_URL = "https://www.taisyaku.jp/data/zandaka.csv";
const DRY = process.argv.includes("--dry");

const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

/** "a","b",1,2 形式の1行を分解する (引用符つき/なし混在) */
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "", inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if (c === "," && !inQ) { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

const num = (s: string | undefined): number | null => {
  if (s == null) return null;
  const t = s.replace(/[",\s]/g, "");
  if (t === "" || t === "-") return null;
  const v = Number(t);
  return isFinite(v) ? v : null;
};

/** "2026/08/12" → "2026-08-12" */
const toIso = (s: string): string | null => {
  const m = s.match(/(\d{4})\/(\d{1,2})\/(\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : null;
};

console.log(`🏦 日証金 貸借残高の取り込み${DRY ? " (ドライラン)" : ""}`);

const res = await fetch(CSV_URL, { headers: { "User-Agent": "Mozilla/5.0 (compatible; CavkaResearch/1.0)" } });
if (!res.ok) { console.error(`取得失敗: ${res.status}`); process.exit(1); }
const buf = Buffer.from(await res.arrayBuffer());
const text = new TextDecoder("shift_jis").decode(buf);
const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
console.log(`  CSV取得: ${(buf.length / 1024).toFixed(0)}KB / ${lines.length}行`);

const header = parseCsvLine(lines[0]).map((h) => h.replace(/"/g, ""));
const col = (name: string) => header.findIndex((h) => h === name);
const IDX = {
  applyDate: col("申込日"), settleDate: col("決済日"),
  ticker: col("銘柄コード"), name: col("銘柄名"),
  exchange: col("取引所区分名"), report: col("速報／確報"),
  loanNew: col("融資新規株数"), loanRepay: col("融資返済株数"), loanBal: col("融資残高株数"),
  lendNew: col("貸株新規株数"), lendRepay: col("貸株返済株数"), lendBal: col("貸株残高株数"),
  netBal: col("差引残高株数"),
  loanBalYen: col("融資残高金額"), lendBalYen: col("貸株残高金額"), netBalYen: col("差引残高金額"),
  turnDays: col("総合回転日数"),
};
const missing = Object.entries(IDX).filter(([, v]) => v < 0).map(([k]) => k);
if (missing.length) { console.error(`⚠ 列が見つかりません: ${missing.join(", ")}`); process.exit(1); }

interface Row {
  date: string; settleDate: string | null; ticker: string; name: string;
  exchange: string; report: string;
  loanNew: number | null; loanRepay: number | null; loanBalance: number | null;
  lendNew: number | null; lendRepay: number | null; lendBalance: number | null;
  netBalance: number | null;
  loanBalanceYen: number | null; lendBalanceYen: number | null; netBalanceYen: number | null;
  turnoverDays: number | null;
  /** 貸借倍率 = 融資残 ÷ 貸株残。1未満は売り長 (踏み上げ候補) */
  ratio: number | null;
}

const rows: Row[] = [];
for (let i = 1; i < lines.length; i++) {
  const f = parseCsvLine(lines[i]);
  const date = toIso(f[IDX.applyDate] ?? "");
  const ticker = (f[IDX.ticker] ?? "").replace(/"/g, "").trim();
  if (!date || !ticker) continue;
  const loanBalance = num(f[IDX.loanBal]);
  const lendBalance = num(f[IDX.lendBal]);
  rows.push({
    date, settleDate: toIso(f[IDX.settleDate] ?? ""), ticker,
    name: (f[IDX.name] ?? "").replace(/"/g, "").trim(),
    exchange: (f[IDX.exchange] ?? "").replace(/"/g, "").trim(),
    report: (f[IDX.report] ?? "").replace(/"/g, "").trim(),
    loanNew: num(f[IDX.loanNew]), loanRepay: num(f[IDX.loanRepay]), loanBalance,
    lendNew: num(f[IDX.lendNew]), lendRepay: num(f[IDX.lendRepay]), lendBalance,
    netBalance: num(f[IDX.netBal]),
    loanBalanceYen: num(f[IDX.loanBalYen]), lendBalanceYen: num(f[IDX.lendBalYen]),
    netBalanceYen: num(f[IDX.netBalYen]),
    turnoverDays: num(f[IDX.turnDays]),
    ratio: loanBalance != null && lendBalance != null && lendBalance > 0
      ? Math.round((loanBalance / lendBalance) * 100) / 100 : null,
  });
}

const dates = [...new Set(rows.map((r) => r.date))];
const active = rows.filter((r) => (r.loanBalance ?? 0) > 0 || (r.lendBalance ?? 0) > 0);
console.log(`  解析: ${rows.length}行 / 申込日 ${dates.join(", ")}`);
console.log(`  残高あり: ${active.length}銘柄  (残高ゼロ ${rows.length - active.length})`);
const top = [...active].sort((a, b) => (b.loanBalanceYen ?? 0) - (a.loanBalanceYen ?? 0)).slice(0, 5);
console.log(`  融資残高(金額)トップ5:`);
for (const t of top) {
  console.log(`    ${t.name} (${t.ticker}) 融資${((t.loanBalanceYen ?? 0) / 1e8).toFixed(0)}億円 / 貸株${((t.lendBalanceYen ?? 0) / 1e8).toFixed(0)}億円 / 倍率${t.ratio ?? "—"}`);
}

if (DRY) { console.log("(ドライランのため保存しません)"); process.exit(0); }

const schema = [
  { name: "date", type: "DATE" }, { name: "settleDate", type: "DATE" },
  { name: "ticker", type: "STRING" }, { name: "name", type: "STRING" },
  { name: "exchange", type: "STRING" }, { name: "report", type: "STRING" },
  { name: "loanNew", type: "INTEGER" }, { name: "loanRepay", type: "INTEGER" }, { name: "loanBalance", type: "INTEGER" },
  { name: "lendNew", type: "INTEGER" }, { name: "lendRepay", type: "INTEGER" }, { name: "lendBalance", type: "INTEGER" },
  { name: "netBalance", type: "INTEGER" },
  { name: "loanBalanceYen", type: "INTEGER" }, { name: "lendBalanceYen", type: "INTEGER" }, { name: "netBalanceYen", type: "INTEGER" },
  { name: "turnoverDays", type: "FLOAT" }, { name: "ratio", type: "FLOAT" },
];

const [exists] = await bq.dataset("cavka").table("jsf_balance").exists();
if (exists) {
  for (const d of dates) {
    await bq.query(`DELETE FROM \`${BQ_PROJECT}.cavka.jsf_balance\` WHERE date = DATE('${d}')`);
  }
}
const tmp = join(tmpdir(), `jsf-${Date.now()}.ndjson`);
writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join("\n"), "utf-8");
try {
  await bq.dataset("cavka").table("jsf_balance").load(tmp, {
    sourceFormat: "NEWLINE_DELIMITED_JSON",
    writeDisposition: "WRITE_APPEND",
    createDisposition: "CREATE_IF_NEEDED",
    schema: { fields: schema },
    timePartitioning: { type: "DAY", field: "date" },
  });
} finally { try { unlinkSync(tmp); } catch {} }
console.log(`✅ BQ cavka.jsf_balance に ${rows.length}行を保存 (${dates.join(", ")})`);
