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
// パーサーは cron (/api/cron/jsf-balance) と共有する。
// 検定に使うデータと本番が同じ解釈になるようにするため、実装は1箇所だけ。
import { parseJsfCsv, JSF_SCHEMA } from "../src/lib/jsf-balance";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const CSV_URL = "https://www.taisyaku.jp/data/zandaka.csv";
const DRY = process.argv.includes("--dry");

const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

console.log(`🏦 日証金 貸借残高の取り込み${DRY ? " (ドライラン)" : ""}`);

const res = await fetch(CSV_URL, { headers: { "User-Agent": "Mozilla/5.0 (compatible; CavkaResearch/1.0)" } });
if (!res.ok) { console.error(`取得失敗: ${res.status}`); process.exit(1); }
const buf = Buffer.from(await res.arrayBuffer());
const rows = parseJsfCsv(buf);
console.log(`  CSV取得: ${(buf.length / 1024).toFixed(0)}KB → ${rows.length}行`);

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

const schema = JSF_SCHEMA;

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
