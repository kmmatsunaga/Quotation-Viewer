/**
 * 🏗 需給検定用パネルの構築 (H10-H20 の土台)
 *
 *   npx tsx scripts/build-margin-panel.mts
 *
 * cavka.jsf_history (日証金の貸借残高) × cavka.daily_features (価格) を
 * 銘柄×日付で結合し、検定に必要な特徴量と先行きリターンを1枚に固める。
 *
 * 設計上の決めごと:
 *
 *  1. 【先読みの排除】日証金の残高は申込日Dの翌営業日に公表される。
 *     よってシグナル日 D の情報で建てられるのは D+1 の引け。
 *     先行きリターンはすべて【D+1の引けを起点】に測る。
 *
 *  2. 【先行きリターンは自前で計算】daily_features_labeled は 2024-10 以降しか
 *     無く、日証金の718営業日を活かせない。LEAD で自前計算して全期間を使う。
 *
 *  3. 【時価総額比は使えない】cavka.market_cap は1日分しか無い。過去日に
 *     今日の時価総額を当てると先読みになる。代わりに
 *     loanDaysToCover = 融資残高金額 ÷ 20日平均売買代金 (何日分の出来高に
 *     相当する買い建てが溜まっているか) を過熱の尺度にする。
 *     ※ 事前宣言 (H10/H19) からの逸脱。理由はここに記録した通り。
 *
 *  4. 【統制群のために規模区分を持たせる】各日の売買代金で3分位。
 *     箱往復とPEADの検定で「規模を揃えないと結論がひっくり返る」ことを
 *     3回経験しているため、パネルの時点で区分を持たせておく。
 *
 * 出力: BQ cavka.margin_panel (entryDate パーティション)
 */

import { BigQuery } from "@google-cloud/bigquery";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

const MIN_TURNOVER = 1e8;   // 流動性の関門。統制群も同じ条件で揃える

const sql = `
CREATE OR REPLACE TABLE \`${P}.margin_panel\`
PARTITION BY entryDate AS
WITH
-- 営業日に連番を振る (D+1 を引くため)
td AS (
  SELECT date, ROW_NUMBER() OVER (ORDER BY date) AS rn
  FROM (SELECT DISTINCT date FROM \`${P}.daily_features\` WHERE date >= '2023-09-01')
),
-- 日証金: 銘柄ごとの時系列特徴 (5日変化・60日ピーク比)
jsf AS (
  SELECT
    j.date AS sigDate, j.ticker,
    j.loanBalance AS loan, j.lendBalance AS lend, j.ratio, j.premiumRate, j.restriction,
    LAG(j.loanBalance, 5) OVER w AS loanLag5,
    LAG(j.lendBalance, 5) OVER w AS lendLag5,
    MAX(j.loanBalance) OVER (PARTITION BY j.ticker ORDER BY j.date
                             ROWS BETWEEN 60 PRECEDING AND CURRENT ROW) AS loanPeak60
  FROM \`${P}.jsf_history\` j
  WHERE j.loanBalance IS NOT NULL
  WINDOW w AS (PARTITION BY j.ticker ORDER BY j.date)
),
-- 価格側: 先行きリターンを自前で計算 (起点は各行の引け)
px AS (
  SELECT
    f.date, f.ticker, f.sector, f.close, f.turnover, f.ret5dPct, f.ret20dPct,
    f.isHigh20, f.isLow20, f.terrainScore, f.rsi14,
    AVG(f.turnover) OVER (PARTITION BY f.ticker ORDER BY f.date
                          ROWS BETWEEN 19 PRECEDING AND CURRENT ROW) AS turnover20,
    -- 実現ボラティリティ (C-2 低ボラティリティ・アノマリー用)。
    -- 当日を含む過去60営業日の日次変化率の標準偏差。
    STDDEV_SAMP(f.dayChangePct) OVER (PARTITION BY f.ticker ORDER BY f.date
                          ROWS BETWEEN 59 PRECEDING AND CURRENT ROW) AS vol60,
    SAFE_DIVIDE(LEAD(f.close, 5)  OVER w2, f.close) * 100 - 100 AS fwd5,
    SAFE_DIVIDE(LEAD(f.close, 20) OVER w2, f.close) * 100 - 100 AS fwd20,
    SAFE_DIVIDE(LEAD(f.close, 60) OVER w2, f.close) * 100 - 100 AS fwd60
  FROM \`${P}.daily_features\` f
  WHERE f.date >= '2023-09-01' AND f.close IS NOT NULL
    -- 株価50円未満は除外。ETFの終値破損 (例: 1629 が 288.6→0.6→288.7 と往復し
    -- 「5日で+51,955%」を生んでいた) がここに集中していた。2026-08-14 に実測して判明。
    AND f.close >= 50
  WINDOW w2 AS (PARTITION BY f.ticker ORDER BY f.date)
),
-- ネットキャッシュ (H20用。銘柄ごとの最新値を静的に使う)
nc AS (
  SELECT ticker, ANY_VALUE(nc_ratio) AS ncRatio
  FROM (
    SELECT ticker, nc_ratio,
           ROW_NUMBER() OVER (PARTITION BY ticker ORDER BY date DESC) AS rn
    FROM \`${P}.net_cash\`
  ) WHERE rn = 1
  GROUP BY ticker
),
joined AS (
  SELECT
    e.date AS entryDate, j.sigDate, j.ticker, p.sector,
    p.close, p.turnover, p.turnover20, p.vol60, p.ret5dPct, p.ret20dPct,
    p.isHigh20, p.isLow20, p.terrainScore, p.rsi14,
    j.loan, j.lend, j.ratio, j.premiumRate, j.restriction,
    j.loan * p.close AS loanYen,
    SAFE_DIVIDE(j.loan * p.close, p.turnover20) AS loanDaysToCover,
    SAFE_DIVIDE(j.loan - j.loanLag5, j.loanLag5) * 100 AS loanChg5Pct,
    SAFE_DIVIDE(j.lend - j.lendLag5, j.lendLag5) * 100 AS lendChg5Pct,
    SAFE_DIVIDE(j.loan - j.loanPeak60, j.loanPeak60) * 100 AS loanVsPeak60Pct,
    nc.ncRatio,
    p.fwd5, p.fwd20, p.fwd60
  FROM jsf j
  JOIN td s   ON s.date = j.sigDate            -- シグナル日の連番
  JOIN td e   ON e.rn = s.rn + 1               -- ★ 建てられるのは翌営業日
  JOIN px p   ON p.date = e.date AND p.ticker = j.ticker
  LEFT JOIN nc ON nc.ticker = j.ticker
  WHERE p.turnover >= ${MIN_TURNOVER}
)
SELECT
  * EXCEPT (fwd5, fwd20, fwd60),
  -- 常識的にありえない先行きリターンはデータ異常として NULL にする (行は残す)。
  -- 分割・併合や配信事故で桁が飛ぶことがあり、1件の +51,955% が平均を支配していた。
  -- 閾値は「日本株で5日/20日/60日に実際に起きうる上限」を大きめに取ったもの。
  IF(ABS(fwd5)  <= 60,  fwd5,  NULL) AS fwd5,
  IF(ABS(fwd20) <= 120, fwd20, NULL) AS fwd20,
  IF(ABS(fwd60) <= 200, fwd60, NULL) AS fwd60,
  NTILE(3) OVER (PARTITION BY entryDate ORDER BY turnover) AS sizeTercile,
  -- 1 = 低ボラ / 3 = 高ボラ (C-2 のスプレッド用)
  IF(vol60 IS NULL, NULL, NTILE(3) OVER (PARTITION BY entryDate ORDER BY vol60)) AS volTercile
FROM joined
`;

console.log("🏗 需給検定パネルを構築中 (jsf_history × daily_features)…");
const [job] = await bq.createQueryJob({ query: sql, location: "asia-northeast1" });
await job.getQueryResults();
const [meta] = await job.getMetadata();
const gb = Number(meta.statistics?.totalBytesProcessed ?? 0) / 1e9;
console.log(`  スキャン量: ${gb.toFixed(2)} GB`);

const [stat] = await bq.query(`
  SELECT COUNT(*) AS n, COUNT(DISTINCT entryDate) AS days, COUNT(DISTINCT ticker) AS tickers,
         FORMAT_DATE('%Y-%m-%d', MIN(entryDate)) AS d0,
         FORMAT_DATE('%Y-%m-%d', MAX(entryDate)) AS d1,
         COUNTIF(fwd20 IS NOT NULL) AS withFwd20,
         COUNTIF(fwd60 IS NOT NULL) AS withFwd60,
         COUNTIF(loanChg5Pct IS NOT NULL) AS withChg5,
         COUNTIF(ncRatio IS NOT NULL) AS withNc
  FROM \`${P}.margin_panel\``);
const s = (stat as Record<string, number | string>[])[0];
console.log(`✅ margin_panel: ${Number(s.n).toLocaleString()}行 / ${s.days}営業日 / ${s.tickers}銘柄 (${s.d0} 〜 ${s.d1})`);
console.log(`   fwd20あり ${Number(s.withFwd20).toLocaleString()} / fwd60あり ${Number(s.withFwd60).toLocaleString()}`);
console.log(`   買い残5日変化あり ${Number(s.withChg5).toLocaleString()} / NC比率あり ${Number(s.withNc).toLocaleString()}`);
