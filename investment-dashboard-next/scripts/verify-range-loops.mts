/**
 * 🔬 箱往復スクリーナーの out-of-sample 検証
 *
 *   npx tsx scripts/verify-range-loops.mts [horizonBars]
 *
 * 問い: 「過去に箱を往復していた銘柄が、その後も往復し続けるのか」
 *       特に【箱の下端で買うと、その後に市場を上回るのか】。
 *
 * 後知恵バイアスを避けるための設計:
 *  1. 各基準日 D では【D までのデータだけ】で箱を作り、関門を判定する。
 *  2. 成績は D の翌日以降 H営業日で測る。D の情報は一切使わない。
 *  3. 基準日どうしを H営業日ずつ離す (窓を重ねない)。
 *     重なった窓で t 値を出すと過大評価になることは仮説ラボv2で学習済み。
 *     → 各基準日 = 独立した1観測として、基準日をまたいで t 検定する。
 *  4. 統制群を必ず取る。テーマレーダーの失敗 (市場ベースライン込みで
 *     「見せかけの効果」を出した) を繰り返さないため、超過収益は
 *     日経に対して測り、さらに「同じ流動性条件を満たす全銘柄」と比較する。
 *
 * 出力は判定ではなく素の数字。採用するかどうかは人間が決める。
 */

import { BigQuery } from "@google-cloud/bigquery";
import { computeRangeLoop, passesLoopGates } from "../src/lib/range-loops";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

const HORIZON = Number(process.argv[2] ?? 60);   // 先行き何営業日で測るか
const LOOKBACK_BARS = 500;                        // 箱を作る窓 (約2年)
const NEAR_LOW = 25;                              // 「下端」とみなす位置 %
const NEAR_HIGH = 75;                             // 「上端」とみなす位置 %

console.log(`🔬 箱往復の検証  先行き=${HORIZON}営業日  箱の窓=${LOOKBACK_BARS}営業日`);

// ── 1. 営業日カレンダー + 日経の水準 ──
const [calRows] = await bq.query(`
  SELECT FORMAT_DATE('%Y-%m-%d', date) AS d, ANY_VALUE(nikkeiChangePct) AS nk
  FROM \`${BQ_PROJECT}.cavka.daily_features\`
  GROUP BY d ORDER BY d
`);
const cal = (calRows as { d: string; nk: number | null }[]);
const dateIdx = new Map<string, number>();
cal.forEach((r, i) => dateIdx.set(r.d, i));
// 日経を指数化 (基準100)
const nkLevel: number[] = [];
let lvl = 100;
for (const r of cal) { lvl *= 1 + (r.nk ?? 0) / 100; nkLevel.push(lvl); }
console.log(`  営業日 ${cal.length}日 (${cal[0].d} 〜 ${cal[cal.length - 1].d})`);

// ── 2. 基準日を H営業日おきに置く (窓を重ねない) ──
const snapshots: number[] = [];
for (let i = LOOKBACK_BARS; i + HORIZON < cal.length; i += HORIZON) snapshots.push(i);
console.log(`  独立した基準日: ${snapshots.length}回 (${cal[snapshots[0]].d} 〜 ${cal[snapshots[snapshots.length - 1]].d})`);
if (snapshots.length < 5) { console.log("⚠ 基準日が少なすぎます"); process.exit(1); }

// ── 3. 銘柄ごとにストリームで処理 (431万行を一度にメモリへ載せない) ──
type Bucket = "loopLow" | "loopHigh" | "loopMid" | "control";
const acc = new Map<number, Map<Bucket, { sum: number; n: number }>>();
const stayAcc = new Map<number, { sum: number; n: number }>();      // 関門通過銘柄が箱に留まった割合
const stayCtlAcc = new Map<number, { sum: number; n: number }>();   // 統制群が「自分の箱」に留まった割合
for (const s of snapshots) {
  acc.set(s, new Map([
    ["loopLow", { sum: 0, n: 0 }], ["loopHigh", { sum: 0, n: 0 }],
    ["loopMid", { sum: 0, n: 0 }], ["control", { sum: 0, n: 0 }],
  ]));
  stayAcc.set(s, { sum: 0, n: 0 });
  stayCtlAcc.set(s, { sum: 0, n: 0 });
}

/** 先行き期間のうち、価格が [low, high] (±10%) に収まっていた割合 % */
function stayRate(closes: number[], from: number, to: number, low: number, high: number): number {
  const tol = (high - low) * 0.10;
  let inside = 0;
  for (let k = from + 1; k <= to; k++) if (closes[k] >= low - tol && closes[k] <= high + tol) inside++;
  return (inside / (to - from)) * 100;
}

function add(s: number, b: Bucket, v: number) { const e = acc.get(s)!.get(b)!; e.sum += v; e.n++; }

const stream = bq.createQueryStream({
  query: `
    SELECT ticker, FORMAT_DATE('%Y-%m-%d', date) AS d, close, turnover
    FROM \`${BQ_PROJECT}.cavka.daily_features\`
    WHERE close IS NOT NULL AND close > 0
    ORDER BY ticker, date
  `,
});

let curTicker: string | null = null;
let idxs: number[] = [], closes: number[] = [], turns: number[] = [];
let tickersDone = 0;

function flush() {
  if (!curTicker || idxs.length < LOOKBACK_BARS + HORIZON) return;
  tickersDone++;

  // master index → この銘柄の配列位置
  const posOf = new Map<number, number>();
  idxs.forEach((mi, k) => posOf.set(mi, k));

  for (const s of snapshots) {
    const kNow = posOf.get(s);
    const kFwd = posOf.get(s + HORIZON);
    if (kNow == null || kFwd == null) continue;              // その日に取引が無い銘柄は対象外
    if (kNow < LOOKBACK_BARS - 1) continue;

    const window = closes.slice(kNow - LOOKBACK_BARS + 1, kNow + 1);
    const medTurn = [...turns.slice(kNow - LOOKBACK_BARS + 1, kNow + 1)].sort((a, b) => a - b)[Math.floor(LOOKBACK_BARS / 2)];
    if (!(medTurn >= 1e8)) continue;                          // 流動性: 統制群の条件も同じ

    const ret = (closes[kFwd] / closes[kNow] - 1) * 100;
    const nk = (nkLevel[s + HORIZON] / nkLevel[s] - 1) * 100;
    const excess = ret - nk;

    add(s, "control", excess);                                // 統制群 = 同条件の全銘柄

    const m = computeRangeLoop(window);
    if (!m) continue;

    // 統制群の「箱に留まった率」: 関門を通らない銘柄にも同じ手順で箱をあてはめる。
    // これが無いと 74% が高いのか低いのか判断できない (テーマレーダーの教訓)。
    const sc = stayCtlAcc.get(s)!;
    sc.sum += stayRate(closes, kNow, kFwd, m.low, m.high); sc.n++;

    if (!passesLoopGates(m) || !m.inLoop) continue;

    const b: Bucket = m.nowPos <= NEAR_LOW ? "loopLow" : m.nowPos >= NEAR_HIGH ? "loopHigh" : "loopMid";
    add(s, b, excess);

    const st = stayAcc.get(s)!;
    st.sum += stayRate(closes, kNow, kFwd, m.low, m.high); st.n++;
  }
}

await new Promise<void>((resolve, reject) => {
  stream
    .on("error", reject)
    .on("data", (row: { ticker: string; d: string; close: number; turnover: number | null }) => {
      if (row.ticker !== curTicker) { flush(); curTicker = row.ticker; idxs = []; closes = []; turns = []; }
      const mi = dateIdx.get(row.d);
      if (mi == null) return;
      idxs.push(mi); closes.push(row.close); turns.push(row.turnover ?? 0);
    })
    .on("end", () => { flush(); resolve(); });
});
console.log(`  評価した銘柄: ${tickersDone}`);

// ── 4. 基準日ごとの平均 → 基準日をまたいで t 検定 ──
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
function tStat(xs: number[]): { m: number; t: number; n: number } {
  const n = xs.length, m = mean(xs);
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1));
  return { m, t: sd === 0 ? 0 : m / (sd / Math.sqrt(n)), n };
}

console.log(`\n📊 基準日ごとの超過収益 (対 日経、${HORIZON}営業日先)\n`);
console.log("  基準日       箱の下端     箱の上端     箱の中間     統制群(全銘柄)   箱に留まった率");
const perSnap: Record<Bucket, number[]> = { loopLow: [], loopHigh: [], loopMid: [], control: [] };
const diffLowVsControl: number[] = [];
const stayRates: number[] = [];
const stayCtlRates: number[] = [];
const stayDiff: number[] = [];

for (const s of snapshots) {
  const a = acc.get(s)!;
  const g = (b: Bucket) => { const e = a.get(b)!; return e.n ? e.sum / e.n : null; };
  const lo = g("loopLow"), hi = g("loopHigh"), mid = g("loopMid"), ct = g("control");
  const st = stayAcc.get(s)!;
  const stay = st.n ? st.sum / st.n : null;
  const f = (v: number | null, n?: number) => v == null ? "     —    " : `${(v >= 0 ? "+" : "") + v.toFixed(2)}%${n != null ? `(${n})` : ""}`.padStart(11);
  console.log(`  ${cal[s].d}  ${f(lo, a.get("loopLow")!.n)} ${f(hi, a.get("loopHigh")!.n)} ${f(mid, a.get("loopMid")!.n)} ${f(ct, a.get("control")!.n)}   ${stay == null ? "—" : stay.toFixed(0) + "%"}`);

  if (lo != null) perSnap.loopLow.push(lo);
  if (hi != null) perSnap.loopHigh.push(hi);
  if (mid != null) perSnap.loopMid.push(mid);
  if (ct != null) perSnap.control.push(ct);
  if (lo != null && ct != null) diffLowVsControl.push(lo - ct);
  const sc = stayCtlAcc.get(s)!;
  const stayCtl = sc.n ? sc.sum / sc.n : null;
  if (stay != null) stayRates.push(stay);
  if (stayCtl != null) stayCtlRates.push(stayCtl);
  if (stay != null && stayCtl != null) stayDiff.push(stay - stayCtl);
}

console.log(`\n📈 まとめ (基準日を独立観測とした検定)\n`);
for (const [label, xs] of [
  ["箱の下端で買う", perSnap.loopLow], ["箱の上端で買う", perSnap.loopHigh],
  ["箱の中間で買う", perSnap.loopMid], ["統制群 (同条件の全銘柄)", perSnap.control],
] as [string, number[]][]) {
  if (xs.length < 3) { console.log(`  ${label.padEnd(24)} 観測不足 (n=${xs.length})`); continue; }
  const r = tStat(xs);
  console.log(`  ${label.padEnd(24)} 平均 ${(r.m >= 0 ? "+" : "") + r.m.toFixed(2)}%  t=${r.t.toFixed(2)}  n=${r.n}`);
}
if (diffLowVsControl.length >= 3) {
  const r = tStat(diffLowVsControl);
  console.log(`\n  ★ 下端 − 統制群 の差: 平均 ${(r.m >= 0 ? "+" : "") + r.m.toFixed(2)}%  t=${r.t.toFixed(2)}  n=${r.n}`);
  console.log(`     (これが本命の問い。|t| が 2.5 未満なら「効果は測れなかった」)`);
}
if (stayRates.length && stayCtlRates.length) {
  console.log(`\n  箱に留まり続けた割合  関門通過: ${mean(stayRates).toFixed(1)}%  /  統制群: ${mean(stayCtlRates).toFixed(1)}%`);
  if (stayDiff.length >= 3) {
    const r = tStat(stayDiff);
    console.log(`  ★ 留まりやすさの差: ${(r.m >= 0 ? "+" : "") + r.m.toFixed(1)}ポイント  t=${r.t.toFixed(2)}  n=${r.n}`);
    console.log(`     (「箱だった銘柄は箱であり続けるか」への答え)`);
  }
}
console.log("");
