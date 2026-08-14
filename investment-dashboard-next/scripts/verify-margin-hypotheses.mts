/**
 * 🔬 H10-H20: 需給仮説の検定 (日証金の貸借残高)
 *
 *   npx tsx scripts/verify-margin-hypotheses.mts
 *
 * 事前宣言: scripts/hypotheses/predeclare-supply-demand-2026-08.md (2026-08-13 固定)
 * 土台:     cavka.margin_panel (build-margin-panel.mts で構築)
 *
 * ── 統計の作法 (過去の失敗から積み上げた4点) ──
 *
 *  ① 先読みしない: 残高は申込日の翌営業日に公表される。建てるのは【翌営業日の引け】。
 *     パネルの entryDate が既にその日付になっている。
 *
 *  ② 統制群は「同じ日・同じ規模区分・シグナル非該当」。
 *     テーマレーダー/箱往復/PEAD で3回連続、統制群の揃え方で結論がひっくり返った。
 *     規模を揃えないと「2024-2026は小型株が劣後した」を仮説の効果と誤読する。
 *
 *  ③ 窓の重なりで t を膨らませない: 先行きH日の観測は連日だと重なる。
 *     H日おきの【非重複サブサンプル】で t を計算し、開始位置をずらした H通りの
 *     位相すべてで求めて、その中央値を採用する (全データを使いつつ重複を避ける)。
 *
 *  ④ 多重検定を明示: 11本まとめて回すので、|t|>=2.5 が1本出るのは偶然でもありうる。
 *     期待偽陽性数を併記する。
 *
 * 判定 (事前宣言どおり・変更禁止): 予測した方向 かつ |t| >= 2.5
 */

import { BigQuery } from "@google-cloud/bigquery";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

const T_GATE = 2.5;

interface Hyp {
  id: string;
  label: string;
  pred: string;              // シグナルの条件 (SQL)
  horizon: 5 | 20 | 60;
  expect: "up" | "down";     // 事前に宣言した方向
  note?: string;
}

const HYPS: Hyp[] = [
  // ── 過熱の測定 (キオクシア型) ──
  { id: "H10", label: "買い建てが厚い (出来高日数 上位10%)", pred: "dtcDecile = 10", horizon: 20, expect: "down",
    note: "時価総額比が使えないため『融資残高÷20日平均売買代金』で代用" },
  { id: "H11", label: "買い残+30%↑ かつ 株価+10%↑ (群衆流入)", pred: "loanChg5Pct >= 30 AND ret5dPct >= 10", horizon: 20, expect: "down" },
  { id: "H12", label: "株価+10%↑ なのに買い残が減少", pred: "ret5dPct >= 10 AND loanChg5Pct <= 0", horizon: 20, expect: "up" },
  { id: "H13", label: "貸借倍率 > 10 (買い一辺倒)", pred: "ratio > 10", horizon: 60, expect: "down" },
  { id: "H14", label: "急落-10%↓ に買い残急増 (ナンピン)", pred: "ret5dPct <= -10 AND loanChg5Pct >= 30", horizon: 60, expect: "down" },
  // ── 需給の解消・踏み上げ ──
  { id: "H15", label: "買い残がピークから30%以上減 (整理完了)", pred: "loanVsPeak60Pct <= -30", horizon: 60, expect: "up" },
  { id: "H16", label: "貸株急増 かつ 20日高値更新 (踏み上げ)", pred: "lendChg5Pct >= 30 AND isHigh20", horizon: 5, expect: "up" },
  { id: "H17", label: "貸借倍率 < 1 (売り長)", pred: "ratio < 1 AND lend >= 10000 AND loan >= 10000", horizon: 20, expect: "up" },
  // ── 手持ち特徴量との合成 ──
  { id: "H18", label: "業種が過熱(5日+10%) かつ 買い残急増", pred: "sectorRet5 >= 10 AND loanChg5Pct >= 30", horizon: 20, expect: "down" },
  { id: "H19", label: "脆弱地形 上位 かつ 買い建て厚い", pred: "terrainDecile >= 9 AND dtcDecile >= 9", horizon: 20, expect: "down" },
  { id: "H20", label: "NC比率 良好 かつ 買い建てが薄い", pred: "ncRatio >= 1 AND dtcDecile <= 2", horizon: 60, expect: "up" },
];

/**
 * 較正用のサニティチェック (仮説ではない)。
 * 需給と無関係で、日本株で符号がほぼ分かっている既知の現象を同じエンジンに通す。
 * ここで何も出ないならエンジンか統制群の作りが壊れている、と判定するための対照実験。
 */
const SANITY: Hyp[] = [
  { id: "S-1", label: "[較正] 5日で-15%以下の急落 → 短期反発", pred: "ret5dPct <= -15", horizon: 5, expect: "up" },
  { id: "S-2", label: "[較正] RSI14 > 75 の過熱 → 短期反落", pred: "rsi14 > 75", horizon: 5, expect: "down" },
];

const fwdCol = (h: number) => (h === 5 ? "fwd5" : h === 20 ? "fwd20" : "fwd60");

/** 各営業日について「シグナル群 − 同日同規模の非該当群」の差を出す */
async function dailyDiffs(h: Hyp): Promise<{ d: string; diff: number; n: number }[]> {
  const f = fwdCol(h.horizon);
  const q = `
    WITH base AS (
      SELECT *,
        NTILE(10) OVER (PARTITION BY entryDate ORDER BY loanDaysToCover) AS dtcDecile,
        NTILE(10) OVER (PARTITION BY entryDate ORDER BY terrainScore)    AS terrainDecile,
        AVG(ret5dPct) OVER (PARTITION BY entryDate, sector)              AS sectorRet5
      FROM \`${P}.margin_panel\`
      WHERE ${f} IS NOT NULL
    ),
    cell AS (
      SELECT entryDate, sizeTercile,
        AVG(IF(${h.pred}, ${f}, NULL))       AS sigMean,
        COUNTIF(${h.pred})                    AS sigN,
        AVG(IF(NOT (${h.pred}), ${f}, NULL)) AS ctlMean,
        COUNTIF(NOT (${h.pred}))              AS ctlN
      FROM base
      GROUP BY entryDate, sizeTercile
    )
    SELECT FORMAT_DATE('%Y-%m-%d', entryDate) AS d,
           SAFE_DIVIDE(SUM(sigN * (sigMean - ctlMean)), SUM(sigN)) AS diff,
           SUM(sigN) AS n
    FROM cell
    WHERE sigN > 0 AND ctlN >= 20 AND sigMean IS NOT NULL AND ctlMean IS NOT NULL
    GROUP BY entryDate
    HAVING diff IS NOT NULL
    ORDER BY entryDate
  `;
  const [rows] = await bq.query(q);
  return rows as { d: string; diff: number; n: number }[];
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
function tOf(xs: number[]): number {
  if (xs.length < 3) return 0;
  const m = mean(xs);
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
  return sd === 0 ? 0 : m / (sd / Math.sqrt(xs.length));
}
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

console.log(`🔬 需給仮説 H10-H20 の検定  (判定: 予測方向 かつ |t| >= ${T_GATE})\n`);

interface Result extends Hyp { effect: number; med: number; t: number; days: number; trades: number; pass: boolean }
const results: Result[] = [];

async function run(h: Hyp, into: Result[]) {
  const rows = await dailyDiffs(h);
  if (rows.length < 30) {
    console.log(`  ${h.id} ${h.label.padEnd(34)} 観測日不足 (${rows.length}日)`);
    return;
  }
  const diffs = rows.map((r) => r.diff);
  const trades = rows.reduce((a, r) => a + Number(r.n), 0);

  // 位相をずらした非重複サブサンプルで t を計算し、その中央値を採る
  const H = h.horizon;
  const ts: number[] = [];
  for (let off = 0; off < H; off++) {
    const sub: number[] = [];
    for (let i = off; i < diffs.length; i += H) sub.push(diffs[i]);
    if (sub.length >= 5) ts.push(tOf(sub));
  }
  const t = ts.length ? median(ts) : 0;
  const effect = mean(diffs);
  const med = median(diffs);          // 平均が外れ値に支配されていないかの確認用
  const dirOk = h.expect === "up" ? effect > 0 : effect < 0;
  const pass = dirOk && Math.abs(t) >= T_GATE;

  into.push({ ...h, effect, med, t, days: rows.length, trades, pass });
  const arrow = h.expect === "up" ? "↑予測" : "↓予測";
  const warn = Math.sign(effect) !== Math.sign(med) ? " ⚠平均と中央値が逆" : "";
  console.log(
    `  ${h.id} ${h.label.padEnd(34)} ${arrow}  ` +
    `平均 ${(effect >= 0 ? "+" : "") + effect.toFixed(3)}%  中央 ${(med >= 0 ? "+" : "") + med.toFixed(3)}%  t=${t.toFixed(2)}  ` +
    `${h.horizon}日先/${rows.length}日/延べ${trades.toLocaleString()}件  ${pass ? "✅採用" : "—"}${warn}`,
  );
}

for (const h of HYPS) await run(h, results);

console.log(`\n🧪 較正 (エンジンが効果を検出できるかの対照実験)\n`);
const sanity: Result[] = [];
for (const s of SANITY) await run(s, sanity);
const sanityOk = sanity.filter((s) => Math.abs(s.t) >= 2).length;
console.log(`   → 既知の現象 ${sanity.length}本中 ${sanityOk}本で |t|>=2 を検出` +
  `${sanityOk === 0 ? "  ⚠ エンジンか統制群の作りを疑うべき" : "  (エンジンは動いている)"}`);

const passed = results.filter((r) => r.pass);
const expectedFalse = results.length * 0.0124;   // |t|>=2.5 両側 ≈ p 0.0124
console.log(`\n📊 まとめ`);
console.log(`   検定した仮説: ${results.length}本 / 採用: ${passed.length}本`);
console.log(`   偶然で採用されうる本数の期待値: ${expectedFalse.toFixed(2)}本`);
if (passed.length) {
  console.log(`\n   採用された仮説:`);
  for (const r of passed) {
    console.log(`     ${r.id} ${r.label}`);
    console.log(`        効果 ${(r.effect >= 0 ? "+" : "") + r.effect.toFixed(3)}% (${r.horizon}日先, 統制群比) / t=${r.t.toFixed(2)}`);
    if (r.note) console.log(`        注: ${r.note}`);
  }
  console.log(`\n   ⚠ 採用は「実戦投入してよい」ではない。事前宣言どおり、翌四半期の`);
  console.log(`     ホールドアウトで再確認するまでは候補のまま扱う。`);
}
console.log("");
