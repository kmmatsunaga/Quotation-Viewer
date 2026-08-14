/**
 * 🔧 daily_features_labeled の全量作り直し (ローカル実行)
 *
 *   npx tsx scripts/rebuild-labeled.mts
 *
 * なぜ手動なのか (2026-08-14 に判明):
 *   cron/pattern-incubate には「labeled が元テーブルの期間を覆っていなければ
 *   全量で作り直す」自己修復がある。2026-08-04 に daily_features を4.7年へ
 *   拡張したため、labeled (2024-10〜) が覆えなくなり、以後【毎晩フルリビルドが
 *   選ばれては 120秒の制限で落ちる】状態が続いていた (labeled は 08-03 で停止)。
 *
 *   フルリビルドは 430万行 × 6つの LEAD 窓で、cron の時間枠に収まらない。
 *   一度ここで作り直して覆いを回復すれば、以後は cron の差分更新で回る。
 */

import { BigQuery } from "@google-cloud/bigquery";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

// ⚠ 既存テーブルはパーティション無しで作られており、CREATE OR REPLACE では
//   「パーティション構成は置換で変更できない」と拒否される (2026-08-14 に判明。
//    cron が毎晩これで落ちていた真因)。DROP してから作り直す。
//   labeled は daily_features から再生成できる派生データなので、消しても復元可能。
const qDrop = `DROP TABLE IF EXISTS \`${P}.daily_features_labeled\``;

const q = `
CREATE TABLE \`${P}.daily_features_labeled\`
PARTITION BY date AS
SELECT *,
  LEAD(openToClosePct) OVER w AS nextO2C,
  LEAD(gapPct) OVER w AS nextGap,
  LEAD(close) OVER w / NULLIF(close,0) * 100 - 100 AS nextC2C,
  LEAD(close, 5)  OVER w / NULLIF(close,0) * 100 - 100 AS fwd5dPct,
  LEAD(close, 20) OVER w / NULLIF(close,0) * 100 - 100 AS fwd20dPct,
  LEAD(close, 60) OVER w / NULLIF(close,0) * 100 - 100 AS fwd60dPct
FROM \`${P}.daily_features\`
WINDOW w AS (PARTITION BY ticker ORDER BY date)
`;

console.log("🔧 daily_features_labeled を全量作り直し中…");
const t0 = Date.now();
await bq.query({ query: qDrop, location: "asia-northeast1" });
console.log("  既存テーブルを削除 (パーティション構成を付け直すため)");
const [job] = await bq.createQueryJob({ query: q, location: "asia-northeast1" });
await job.getQueryResults();
const [meta] = await job.getMetadata();
const sec = (Date.now() - t0) / 1000;
console.log(`  所要 ${sec.toFixed(1)}秒 / スキャン ${(Number(meta.statistics?.totalBytesProcessed ?? 0) / 1e9).toFixed(2)} GB`);

const [[s]] = await bq.query(`
  SELECT COUNT(*) AS n,
    FORMAT_DATE('%Y-%m-%d', MIN(date)) AS d0,
    FORMAT_DATE('%Y-%m-%d', MAX(date)) AS d1,
    COUNTIF(fwd20dPct IS NOT NULL) AS f20,
    COUNTIF(fwd60dPct IS NOT NULL) AS f60
  FROM \`${P}.daily_features_labeled\``);
console.log(`✅ ${Number(s.n).toLocaleString()}行 (${s.d0} 〜 ${s.d1})  fwd20あり ${Number(s.f20).toLocaleString()} / fwd60あり ${Number(s.f60).toLocaleString()}`);
console.log("   以後は cron/pattern-incubate の差分更新で維持されます");
