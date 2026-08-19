/**
 * 🏗 需給検定パネルの定義 (SQL)
 *
 * このSQLは【手動スクリプトと cron の両方】が使う唯一の定義。
 * 2箇所に書くと必ずズレるので、実装はここだけに置く。
 *   - scripts/build-margin-panel.mts (手動・初回や作り直し)
 *   - /api/cron/margin-panel        (毎晩の自動更新)
 *
 * 中身の設計判断はスクリプト側のヘッダコメントに記載。要点:
 *   ・残高は申込日の翌営業日に公表されるので、建てられるのは D+1 の引け
 *   ・先行きリターンは自前計算 (labeled は期間が足りない)
 *   ・時価総額比は使えないので「融資残高 ÷ 20日平均売買代金」で代用
 *   ・統制群のために規模3分位を持たせる
 */

export const MIN_TURNOVER = 1e8;

export function buildMarginPanelSql(project: string): string {
  const P = `${project}.cavka`;
  return `

CREATE OR REPLACE TABLE \`${P}.margin_panel\`
PARTITION BY entryDate AS
WITH
-- 営業日に連番を振る (D+1 を引くため)
td AS (
  SELECT date, ROW_NUMBER() OVER (ORDER BY date) AS rn
  FROM (SELECT DISTINCT date FROM \`${P}.daily_features\` WHERE date >= '2023-09-01')
),
-- 日証金の残高は【2つのテーブルに分かれている】。必ず両方を繋ぐこと。
--   jsf_history … 2023-09〜2026-08-12 の一括収集ぶん (以後は増えない)
--   jsf_balance … 毎日の cron が積んでいるぶん (2026-08-13〜)
-- 2026-08-18: パネルが jsf_history だけを読んでおり、毎日貯めたデータが
--   検定に流れ込んでいなかった。12月の答え合わせが「新データ0日」のまま
--   永久に始まらない状態だった。境界は history の最終日で切って重複を防ぐ。
jsf_src AS (
  SELECT date, ticker, loanBalance, lendBalance, ratio
  FROM \`${P}.jsf_history\`
  WHERE loanBalance IS NOT NULL
  UNION ALL
  SELECT date, ticker, loanBalance, lendBalance, ratio
  FROM \`${P}.jsf_balance\`
  WHERE loanBalance IS NOT NULL
    AND date > (SELECT MAX(date) FROM \`${P}.jsf_history\`)
),
-- 同じ銘柄が複数市場 (東証およびPTS / 札証など) で出るため、
-- 建玉が最も大きい行を代表にして 1銘柄1日1行へ畳む。
jsf_one AS (
  SELECT date, ticker, loanBalance, lendBalance, ratio
  FROM (
    SELECT *, ROW_NUMBER() OVER (
      PARTITION BY date, ticker ORDER BY loanBalance DESC, lendBalance DESC
    ) AS rn
    FROM jsf_src
  )
  WHERE rn = 1
),
-- 日証金: 銘柄ごとの時系列特徴 (5日変化・60日ピーク比)
jsf AS (
  SELECT
    j.date AS sigDate, j.ticker,
    j.loanBalance AS loan, j.lendBalance AS lend, j.ratio,
    LAG(j.loanBalance, 5) OVER w AS loanLag5,
    LAG(j.lendBalance, 5) OVER w AS lendLag5,
    MAX(j.loanBalance) OVER (PARTITION BY j.ticker ORDER BY j.date
                             ROWS BETWEEN 60 PRECEDING AND CURRENT ROW) AS loanPeak60
  FROM jsf_one j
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
    j.loan, j.lend, j.ratio,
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
}
