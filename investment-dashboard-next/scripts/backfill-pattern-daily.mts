/**
 * 📏 パターン答え合わせのバックフィル
 *
 *   npx tsx scripts/backfill-pattern-daily.mts
 *
 * daily_features の全履歴 (2021-11〜) を【UIと同じ分類エンジン
 * (chart-patterns.ts detectPattern)】で判定し、各営業日×銘柄の
 * トップパターンを BQ cavka.pattern_daily に固める。
 * その後 pattern_outcomes (実測成績の集計) を構築する。
 *
 * 設計上の決めごと:
 *  1. 【SQLに移植しない】分類器をSQLで書き直すと必ずどこかでUIとズレる。
 *     遅くても本物のエンジンを回す。答え合わせは「UIに出るその判定」の
 *     成績でなければ意味がない。
 *  2. 【高値・安値の復元】daily_features は OHLC を生では持たないが、
 *     range = rangePct/100 × 前日終値、low = close − rangePosClose × range
 *     で復元できる (daily-features.ts の定義の逆算)。丸め2桁の誤差は
 *     higherHighs/ATR の判定にしか影響せず許容。
 *  3. 【チャンク処理】4.4M行を一度にメモリへ載せない。
 *     FARM_FINGERPRINT(ticker) MOD 12 で12分割し、分割ごとに
 *     判定→JSONL→load job。初回チャンクのみ TRUNCATE、以降 APPEND。
 */

import { BigQuery } from "@google-cloud/bigquery";
import { writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectPattern, type Candle } from "../src/lib/chart-patterns";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

const CHUNKS = 12;
const MIN_BARS = 80;   // extractFeatures の要求 (MA75 + 余白)

const SCHEMA = {
  fields: [
    { name: "date", type: "DATE" },
    { name: "ticker", type: "STRING" },
    { name: "patternId", type: "STRING" },
    { name: "confidence", type: "INT64" },
  ],
};

interface Row {
  ticker: string;
  d: string;
  close: number;
  openToClosePct: number | null;
  rangePct: number | null;
  rangePosClose: number | null;
}

// テーブルを日付パーティションで用意 (CREATE OR REPLACE はパーティション仕様を
// 変えられない罠があるので、存在すれば DROP してから作る)
async function prepareTable() {
  await bq.query(`DROP TABLE IF EXISTS \`${P}.pattern_daily\``);
  await bq.query(`
    CREATE TABLE \`${P}.pattern_daily\` (
      date DATE, ticker STRING, patternId STRING, confidence INT64
    ) PARTITION BY date`);
}

function toCandles(rows: Row[]): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const prevClose = i > 0 ? rows[i - 1].close : r.close;
    const open = r.openToClosePct != null ? r.close / (1 + r.openToClosePct / 100) : r.close;
    let high = Math.max(open, r.close);
    let low = Math.min(open, r.close);
    if (r.rangePct != null && r.rangePosClose != null && prevClose > 0) {
      const range = (r.rangePct / 100) * prevClose;
      if (range > 0) {
        low = r.close - r.rangePosClose * range;
        high = low + range;
      }
    }
    out.push({ time: r.d, open, high, low, close: r.close, volume: 0 });
  }
  return out;
}

const t0 = Date.now();
console.log("📏 パターン答え合わせバックフィル開始 (UIと同じエンジンで全履歴を判定)");
await prepareTable();

let totalRows = 0;
const tmpDir = join(tmpdir(), "cavka-pattern-backfill");
mkdirSync(tmpDir, { recursive: true });

for (let chunk = 0; chunk < CHUNKS; chunk++) {
  const [rows] = await bq.query({
    query: `
      SELECT ticker, FORMAT_DATE('%Y-%m-%d', date) AS d, close,
             openToClosePct, rangePct, rangePosClose
      FROM \`${P}.daily_features\`
      WHERE MOD(ABS(FARM_FINGERPRINT(ticker)), ${CHUNKS}) = ${chunk}
        AND close IS NOT NULL AND close > 0
      ORDER BY ticker, date`,
    location: "asia-northeast1",
  });

  // 銘柄ごとに系列を切り出して判定
  const lines: string[] = [];
  let i = 0;
  const all = rows as Row[];
  while (i < all.length) {
    let j = i;
    while (j < all.length && all[j].ticker === all[i].ticker) j++;
    const series = all.slice(i, j);
    if (series.length >= MIN_BARS) {
      const candles = toCandles(series);
      for (let k = MIN_BARS - 1; k < candles.length; k++) {
        const det = detectPattern(candles, "daily", 1, k);
        if (det.length > 0) {
          lines.push(JSON.stringify({
            date: series[k].d,
            ticker: series[0].ticker,
            patternId: det[0].pattern.id,
            confidence: Math.round(det[0].confidence),
          }));
        }
      }
    }
    i = j;
  }

  const file = join(tmpDir, `chunk${chunk}.jsonl`);
  writeFileSync(file, lines.join("\n"));
  await bq.dataset("cavka").table("pattern_daily").load(file, {
    sourceFormat: "NEWLINE_DELIMITED_JSON",
    schema: SCHEMA,
    writeDisposition: "WRITE_APPEND",
  });
  unlinkSync(file);
  totalRows += lines.length;
  console.log(`  chunk ${chunk + 1}/${CHUNKS}: 入力${all.length.toLocaleString()}行 → 判定${lines.length.toLocaleString()}行 (累計${totalRows.toLocaleString()}, ${((Date.now() - t0) / 1000).toFixed(0)}s)`);
}

console.log("📊 pattern_outcomes (実測成績) を集計中…");
const { buildPatternOutcomesSql } = await import("../src/lib/pattern-outcomes-sql");
await bq.query({ query: buildPatternOutcomesSql(BQ_PROJECT), location: "asia-northeast1" });

const [stat] = await bq.query(`
  SELECT patternId, horizon, n, winPct, avgRet, h1Avg, h2Avg
  FROM \`${P}.pattern_outcomes\`
  WHERE horizon = 20
  ORDER BY patternId`);
console.log("✅ 完了。horizon=20 のプレビュー:");
for (const r of stat as Record<string, unknown>[]) {
  console.log(`  ${String(r.patternId).padEnd(14)} n=${String(r.n).padStart(8)} win=${r.winPct}% avg=${r.avgRet}% (前半${r.h1Avg}% / 後半${r.h2Avg}%)`);
}
console.log(`⏱ 所要 ${((Date.now() - t0) / 1000 / 60).toFixed(1)}分`);
