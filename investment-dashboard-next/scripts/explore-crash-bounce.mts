/**
 * 🔎 探索: 急落銘柄は戻るのか — 「急落の種類」で分けて見る
 *
 *   npx tsx scripts/explore-crash-bounce.mts
 *
 * ⚠ これは【探索】であって検定ではない。事前宣言していない切り口を後から
 *   試しているので、良い数字が出ても発見ではない。
 *   目的は「次に何を事前宣言すべきか」を決めるための地図づくり。
 *
 * 動機 (2026-08-18 ユーザー):
 *   「急落銘柄がそのあと少し戻る、というのは結構強めの法則に思える」
 *   既に測った版 (5日で-15%以下 → 5日先) は -0.95% (t=-2.29) と逆だった。
 *   ただしそれは【急落の理由を混ぜた平均】。市場全体の巻き添えで落ちたのか、
 *   その銘柄だけの悪材料なのかで、戻り方は違うはず。混ぜればゼロになる。
 *
 * 統制群: 同じ日・同じ規模区分の全銘柄 (急落していない銘柄を含む)。
 *   「その日以降に市場全体が上がった」を効果と誤読しないため。
 */

import { BigQuery } from "@google-cloud/bigquery";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

/** 探索する切り口。pred は base CTE の列を使う */
interface Cut { label: string; pred: string }

const CUTS: Cut[] = [
  { label: "① 1日で-7%以下 (全部まとめて)", pred: "dayChangePct <= -7" },
  { label: "②   └ 市場も下げた日 (日経-1%以下) = 巻き添え", pred: "dayChangePct <= -7 AND nikkeiChangePct <= -1" },
  { label: "③   └ 市場は平穏 (日経0%以上) = 個別の悪材料", pred: "dayChangePct <= -7 AND nikkeiChangePct >= 0" },
  { label: "④ 1日-7%以下 × 出来高3倍以上 (パニック)", pred: "dayChangePct <= -7 AND volumeRatio >= 3" },
  { label: "⑤ 1日-7%以下 × 出来高2倍未満 (静かな下げ)", pred: "dayChangePct <= -7 AND volumeRatio < 2" },
  { label: "⑥ 1日-7%以下 × 安値引け (rangePos<=0.2)", pred: "dayChangePct <= -7 AND rangePosClose <= 0.2" },
  { label: "⑦ 1日-7%以下 × 高値引け (rangePos>=0.6) = 拾われた", pred: "dayChangePct <= -7 AND rangePosClose >= 0.6" },
  { label: "⑧ 5日で-15%以下 (じわ下げ・既測)", pred: "ret5dPct <= -15" },
  { label: "⑨ 市場全体が-2%以下の日に、-5%以下の銘柄", pred: "dayChangePct <= -5 AND nikkeiChangePct <= -2" },
];

const HORIZONS = [1, 5, 20] as const;

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
function tSimple(xs: number[]): number {
  if (xs.length < 3) return 0;
  const m = mean(xs);
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
  return sd === 0 ? 0 : m / (sd / Math.sqrt(xs.length));
}
/** 窓の重なりを避けるため、位相をずらした非重複サブサンプルの t の中央値 */
function phasedT(xs: number[], H: number): number {
  if (H <= 1) return tSimple(xs);
  const ts: number[] = [];
  for (let off = 0; off < H; off++) {
    const sub: number[] = [];
    for (let i = off; i < xs.length; i += H) sub.push(xs[i]);
    if (sub.length >= 5) ts.push(tSimple(sub));
  }
  return ts.length ? median(ts) : 0;
}

console.log(`🔎 急落後の戻りを「急落の種類」で分けて見る (探索)`);
console.log(`   統制群 = 同じ日・同じ規模区分の全銘柄 / 流動性1億以上 / 株価50円以上\n`);

for (const H of HORIZONS) {
  console.log(`━━━ ${H}営業日先 ━━━`);
  for (const cut of CUTS) {
    const q = `
      WITH base AS (
        SELECT date, ticker, dayChangePct, nikkeiChangePct, volumeRatio, rangePosClose,
               ret5dPct, turnover,
               NTILE(3) OVER (PARTITION BY date ORDER BY turnover) AS sizeTercile,
               SAFE_DIVIDE(LEAD(close, ${H}) OVER w, close) * 100 - 100 AS fwd
        FROM \`${P}.daily_features\`
        WHERE date >= '2021-11-01' AND close >= 50 AND turnover >= 1e8
        WINDOW w AS (PARTITION BY ticker ORDER BY date)
      ),
      ok AS (SELECT * FROM base WHERE fwd IS NOT NULL AND ABS(fwd) <= ${H === 1 ? 30 : H === 5 ? 60 : 120}),
      cell AS (
        SELECT date, sizeTercile,
          AVG(IF(${cut.pred}, fwd, NULL))       AS sigMean,
          COUNTIF(${cut.pred})                   AS sigN,
          AVG(IF(NOT (${cut.pred}), fwd, NULL)) AS ctlMean,
          COUNTIF(NOT (${cut.pred}))             AS ctlN
        FROM ok GROUP BY date, sizeTercile
      )
      SELECT FORMAT_DATE('%Y-%m-%d', date) AS d,
             SAFE_DIVIDE(SUM(sigN * (sigMean - ctlMean)), SUM(sigN)) AS diff,
             SUM(sigN) AS n
      FROM cell
      WHERE sigN > 0 AND ctlN >= 20 AND sigMean IS NOT NULL AND ctlMean IS NOT NULL
      GROUP BY date HAVING diff IS NOT NULL ORDER BY date
    `;
    const [rows] = await bq.query(q);
    const r = rows as { d: string; diff: number; n: number }[];
    if (r.length < 20) { console.log(`  ${cut.label.padEnd(44)} 観測日不足 (${r.length}日)`); continue; }
    const diffs = r.map((x) => x.diff);
    const eff = mean(diffs), med = median(diffs), t = phasedT(diffs, H);
    const trades = r.reduce((a, x) => a + Number(x.n), 0);
    const mark = Math.abs(t) >= 2.5 ? (eff > 0 ? " ★戻る側" : " ★下げ続く側") : "";
    console.log(
      `  ${cut.label.padEnd(44)} 平均 ${(eff >= 0 ? "+" : "") + eff.toFixed(3)}%  中央 ${(med >= 0 ? "+" : "") + med.toFixed(3)}%  ` +
      `t=${t.toFixed(2)}  ${r.length}日/延べ${trades.toLocaleString()}件${mark}`,
    );
  }
  console.log("");
}
console.log("※ 探索なので、ここで良く見えたものは【次に事前宣言して測り直す】対象です\n");
