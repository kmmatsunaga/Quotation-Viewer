/**
 * 📏 パターンの「実測の答え合わせ」集計SQL (バックフィルと cron で共有)
 *
 * pattern_daily (毎日のパターン判定 = UIと同じエンジンの出力) を
 * daily_features の先行きリターンと突合し、25パターンごとに
 * 「出現後 5/20/60営業日で実際どうだったか」を固める。
 *
 * 設計上の決めごと:
 *  1. 【流動性ゲート】売買代金1億以上 & 株価100円以上の日だけ集計する。
 *     統計は「実際に売買できる銘柄」について語るべきで、
 *     板の無い銘柄の値動きを混ぜると分布が汚れる。
 *  2. 【ETF腐敗ガード】margin_panel と同じ思想: close≥50、
 *     |fwd5|≤60% / |fwd20|≤100% / |fwd60|≤200% を超える行は
 *     データ破損とみなして NULL (2026-08 の 1629 事件の教訓)。
 *  3. 【安定性の半期分割】期間の前半/後半で別々に集計する。
 *     前半だけで勝っていたパターンは「時代の産物」であって法則ではない。
 *  4. 【ベースライン】同じゲートを通した全行の成績を patternId='__baseline__'
 *     として並記する。パターンの成績は必ずこれと比べて読む。
 *  5. 【見本だけで測る】(v2: 2026-12-15) 画面に出るのは見本 (質52以上 = A/B) だけなので、
 *     型ごとの成績も見本だけで測る。同じマスの型崩れ (C) は patternId='<id>#C' として並記し、
 *     「質の高い見本は、型崩れと比べて成績が違うのか」を確かめられるようにする。
 */

/**
 * 表の名前 (v2: 2026-12-15 の判定エンジン作り直し)。
 * 旧エンジンの表 (pattern_daily / pattern_outcomes) とは別名にしてある。
 * 古いコードが残っている環境 (例: 復帰した Vercel) の定時処理が走っても、
 * 旧判定の行が新しい成績に混ざらないようにするため。
 */
export const PATTERN_DAILY_TABLE = "pattern_daily_v2";
export const PATTERN_OUTCOMES_TABLE = "pattern_outcomes_v2";
export const PATTERN_EXIT_SIM_TABLE = "pattern_exit_sim";

/** 見本 (A/B) と型崩れ (C) の境目。chart-patterns.ts の GRADE_B と同じ値 */
const GRADE_B = 52;

export function buildPatternOutcomesSql(project: string): string {
  const P = `${project}.cavka`;
  return `
CREATE OR REPLACE TABLE \`${P}.${PATTERN_OUTCOMES_TABLE}\` AS
WITH fwd AS (
  SELECT ticker, date, close, turnover,
         LEAD(close, 5)  OVER w AS c5,
         LEAD(close, 20) OVER w AS c20,
         LEAD(close, 60) OVER w AS c60
  FROM \`${P}.daily_features\`
  WHERE close IS NOT NULL AND close > 0
  WINDOW w AS (PARTITION BY ticker ORDER BY date)
),
base AS (
  SELECT
    p.patternId, p.confidence, f.date,
    IF(f.close >= 50 AND ABS((f.c5  / f.close - 1) * 100) <= 60,  (f.c5  / f.close - 1) * 100, NULL) AS fwd5,
    IF(f.close >= 50 AND ABS((f.c20 / f.close - 1) * 100) <= 100, (f.c20 / f.close - 1) * 100, NULL) AS fwd20,
    IF(f.close >= 50 AND ABS((f.c60 / f.close - 1) * 100) <= 200, (f.c60 / f.close - 1) * 100, NULL) AS fwd60
  FROM \`${P}.${PATTERN_DAILY_TABLE}\` p
  JOIN fwd f USING (ticker, date)
  WHERE f.turnover >= 1e8 AND f.close >= 100
),
mid AS (
  SELECT DATE_FROM_UNIX_DATE(CAST((UNIX_DATE(MIN(date)) + UNIX_DATE(MAX(date))) / 2 AS INT64)) AS midDate
  FROM base
),
-- パターン別 + '__baseline__' (全行) を1回のスキャンで出す
tagged AS (
  SELECT IF(confidence >= ${GRADE_B}, patternId, CONCAT(patternId, '#C')) AS patternId, date, fwd5, fwd20, fwd60 FROM base
  UNION ALL
  SELECT '__baseline__', date, fwd5, fwd20, fwd60 FROM base
),
long AS (
  SELECT patternId, date, horizon, ret FROM tagged, UNNEST([
    STRUCT(5 AS horizon, fwd5 AS ret),
    STRUCT(20, fwd20),
    STRUCT(60, fwd60)
  ]) WHERE ret IS NOT NULL
)
SELECT
  l.patternId,
  l.horizon,
  COUNT(*) AS n,
  ROUND(COUNTIF(l.ret > 0) * 100 / COUNT(*), 1) AS winPct,
  ROUND(AVG(l.ret), 2) AS avgRet,
  ROUND(APPROX_QUANTILES(l.ret, 2)[OFFSET(1)], 2) AS medRet,
  -- 半期分割 (安定性チェック): 前半と後半で符号が揃わない成績は信用しない
  COUNTIF(l.date <= m.midDate) AS h1n,
  ROUND(AVG(IF(l.date <= m.midDate, l.ret, NULL)), 2) AS h1Avg,
  ROUND(COUNTIF(l.date <= m.midDate AND l.ret > 0) * 100 / NULLIF(COUNTIF(l.date <= m.midDate), 0), 1) AS h1Win,
  ROUND(AVG(IF(l.date > m.midDate, l.ret, NULL)), 2) AS h2Avg,
  ROUND(COUNTIF(l.date > m.midDate AND l.ret > 0) * 100 / NULLIF(COUNTIF(l.date > m.midDate), 0), 1) AS h2Win,
  CURRENT_TIMESTAMP() AS updatedAt
FROM long l CROSS JOIN mid m
GROUP BY l.patternId, l.horizon
`;
}
