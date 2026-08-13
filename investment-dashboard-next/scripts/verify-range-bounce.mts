/**
 * 🔬 箱往復・洗練版の検証 — 「下端で反発したら買い、上端か箱割れまで持つ」
 *
 *   npx tsx scripts/verify-range-bounce.mts [maxTickers]
 *
 * 粗い版 (verify-range-loops.mts) は「下端ゾーンにいたら買って固定日数持つ」で
 * 優位ゼロだった。ユーザーの指摘「考え方は悪くないはず。材料が足りないのでは」を
 * 受けて、事前に宣言した3つの穴を塞いだ版を回す。
 *
 *  ① 反発の確認: 下端ゾーンから【上に戻った日】だけを合図にする。
 *     落下の最中 (これから箱を割る銘柄) を掴まないため。
 *  ② イベントレース: 固定日数ではなく「上端に着くのが先か、箱割れが先か」で測る。
 *     撤退線 (箱の下端 −15%) を入れて、負けの尻尾を切る。
 *  ③ 配当込み: Yahoo の調整後終値を使う。BQ の終値は配当落ちを含むため、
 *     高配当が多い箱銘柄は【何もしなくても不利に見える】構造的な歪みがあった。
 *
 * 統計の作法 (仮説ラボv2と同じ):
 *  ・箱は各時点で【その日までのデータだけ】から作る。
 *  ・トレードは市場全体のショックで同時多発するため、【四半期ごとに平均】を取り、
 *    四半期を独立観測として t 検定する (トレード単位の t は相関で膨らむ)。
 *  ・統制群 = 同じ流動性条件・同じ売買ルールを、箱の関門を通らない銘柄に適用。
 *
 * 採否の基準 (実行前に固定):
 *   統制群に対する超過が プラス かつ |t| >= 2.5 なら採用。届かなければ撤収。
 */

import { BigQuery } from "@google-cloud/bigquery";
import { computeRangeLoop, passesLoopGates, LOW_ZONE, HIGH_ZONE } from "../src/lib/range-loops";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

const MAX_TICKERS = Number(process.argv[2] ?? 1400);
const LOOKBACK_BARS = 500;
const MAX_HOLD = 120;          // これを超えたら時間切れで手仕舞い
const STOP_BELOW_BOX = 0.15;   // 箱の高さの15%ぶん下抜けたら撤退
const CONCURRENCY = 8;

console.log(`🔬 箱の下端・反発買いの検証 (配当込み・イベントレース)`);
console.log(`   撤退線=箱の下端−${STOP_BELOW_BOX * 100}% / 目標=箱の上端ゾーン / 時間切れ=${MAX_HOLD}営業日\n`);

// ── 1. 流動性のある銘柄を BQ から取る (母集団の定義。ここに箱条件は入れない) ──
const [uRows] = await bq.query(`
  SELECT ticker, COUNT(*) AS bars,
         APPROX_QUANTILES(turnover, 100)[OFFSET(50)] AS medTurnover
  FROM \`${BQ_PROJECT}.cavka.daily_features\`
  WHERE date >= DATE_SUB(CURRENT_DATE('Asia/Tokyo'), INTERVAL 750 DAY)
    AND close IS NOT NULL
  GROUP BY ticker
  HAVING bars >= 450 AND medTurnover >= 1e8
  ORDER BY medTurnover DESC
  LIMIT ${MAX_TICKERS}
`);
const universe = (uRows as { ticker: string }[]).map((r) => r.ticker);
console.log(`  母集団: ${universe.length}銘柄 (流動性のみで選定)`);

// ── 2. Yahoo から調整後終値 (配当込み) を取る ──
async function fetchAdj(sym: string): Promise<{ dates: string[]; adj: number[] } | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(
        `https://query1.finance.yahoo.com/v8/finance/chart/${sym}?range=5y&interval=1d&events=div%2Csplit`,
        { headers: { "User-Agent": "Mozilla/5.0" } },
      );
      if (!res.ok) { if (attempt === 0) continue; return null; }
      const j = await res.json();
      const r = j?.chart?.result?.[0];
      const ts: number[] = r?.timestamp ?? [];
      const adjRaw = r?.indicators?.adjclose?.[0]?.adjclose ?? r?.indicators?.quote?.[0]?.close ?? [];
      const dates: string[] = [], adj: number[] = [];
      for (let i = 0; i < ts.length; i++) {
        const v = adjRaw[i];
        if (typeof v !== "number" || !isFinite(v) || v <= 0) continue;
        dates.push(new Date(ts[i] * 1000 + 9 * 3600 * 1000).toISOString().slice(0, 10));
        adj.push(v);
      }
      return dates.length ? { dates, adj } : null;
    } catch { if (attempt === 1) return null; }
  }
  return null;
}

const nk = await fetchAdj("%5EN225");
if (!nk) { console.error("日経の取得に失敗"); process.exit(1); }
const nkByDate = new Map<string, number>();
nk.dates.forEach((d, i) => nkByDate.set(d, nk.adj[i]));

interface Series { ticker: string; dates: string[]; adj: number[] }
const series: Series[] = [];
let fetched = 0, failed = 0;
for (let i = 0; i < universe.length; i += CONCURRENCY) {
  const chunk = universe.slice(i, i + CONCURRENCY);
  const got = await Promise.all(chunk.map(async (t) => {
    const s = await fetchAdj(`${t}.T`);
    return s && s.adj.length >= LOOKBACK_BARS + 60 ? { ticker: t, ...s } : null;
  }));
  for (const g of got) { if (g) { series.push(g); fetched++; } else failed++; }
  if ((i / CONCURRENCY) % 20 === 0) process.stdout.write(`\r  取得中 ${fetched}件 (失敗${failed})   `);
}
console.log(`\r  調整後終値を取得: ${fetched}銘柄 (失敗${failed})        \n`);

// ── 3. イベントレース方式のバックテスト ──
interface Trade {
  ticker: string; entryDate: string; outcome: "win" | "loss" | "timeout";
  retPct: number; excessPct: number; heldBars: number; passed: boolean;
}
const trades: Trade[] = [];

/**
 * 箱の再計算間隔。500日窓の分位点は1日では動かないので、10営業日ごとに作り直して
 * 間は使い回す。全日再計算だと100万回の分位点計算になり現実的な時間で終わらない。
 * ※ 使い回す箱も【その時点までの過去データ】から作っているので先読みは無い。
 */
const BOX_REFRESH = 10;

for (const s of series) {
  const { adj, dates, ticker } = s;
  let cooldownUntil = -1;   // 決済するまで同じ銘柄で新規建てしない
  let m: ReturnType<typeof computeRangeLoop> = null;
  let boxAt = -1e9;

  for (let t = LOOKBACK_BARS; t < adj.length - 1; t++) {
    if (t - boxAt >= BOX_REFRESH) {
      m = computeRangeLoop(adj.slice(t - LOOKBACK_BARS + 1, t + 1));
      boxAt = t;
    }
    if (t <= cooldownUntil) continue;
    if (!m) continue;

    const height = m.high - m.low;
    const posOf = (v: number) => (v - m.low) / height;
    const posPrev = posOf(adj[t - 1]);
    const posNow = posOf(adj[t]);

    // ① 反発の確認: 前日は下端ゾーン、当日はそこから上に戻った
    if (!(posPrev <= LOW_ZONE && posNow > LOW_ZONE)) continue;

    const entry = adj[t];
    const target = m.low + height * HIGH_ZONE;
    const stop = m.low - height * STOP_BELOW_BOX;

    // ② イベントレース: 上端が先か、箱割れが先か
    let outcome: Trade["outcome"] = "timeout";
    let exitIdx = Math.min(t + MAX_HOLD, adj.length - 1);
    for (let k = t + 1; k <= Math.min(t + MAX_HOLD, adj.length - 1); k++) {
      if (adj[k] >= target) { outcome = "win"; exitIdx = k; break; }
      if (adj[k] <= stop) { outcome = "loss"; exitIdx = k; break; }
    }

    const retPct = (adj[exitIdx] / entry - 1) * 100;
    const nk0 = nkByDate.get(dates[t]), nk1 = nkByDate.get(dates[exitIdx]);
    const mkt = nk0 && nk1 ? (nk1 / nk0 - 1) * 100 : 0;

    trades.push({
      ticker, entryDate: dates[t], outcome,
      retPct, excessPct: retPct - mkt, heldBars: exitIdx - t,
      passed: passesLoopGates(m),
    });
    cooldownUntil = exitIdx;
  }
}

console.log(`  トレード総数: ${trades.length.toLocaleString()}件 (箱の関門通過 ${trades.filter((x) => x.passed).length.toLocaleString()}件 / 通らず ${trades.filter((x) => !x.passed).length.toLocaleString()}件)\n`);
if (trades.length < 50) { console.log("トレードが少なすぎます"); process.exit(0); }

// ── 4. 集計 ──
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
function tStat(xs: number[]) {
  const n = xs.length, m = mean(xs);
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1));
  return { m, t: sd === 0 ? 0 : m / (sd / Math.sqrt(n)), n };
}
const quarterOf = (d: string) => `${d.slice(0, 4)}Q${Math.floor(Number(d.slice(5, 7) - 1) / 3) + 1}`;

function summarize(label: string, list: Trade[]) {
  if (list.length < 20) { console.log(`【${label}】トレード不足 (${list.length}件)\n`); return null; }
  const wins = list.filter((x) => x.outcome === "win");
  const losses = list.filter((x) => x.outcome === "loss");
  const timeouts = list.filter((x) => x.outcome === "timeout");
  console.log(`【${label}】${list.length.toLocaleString()}件`);
  console.log(`  上端到達 ${wins.length} (${(wins.length / list.length * 100).toFixed(1)}%) 平均 +${mean(wins.map((x) => x.retPct)).toFixed(2)}% / ${Math.round(mean(wins.map((x) => x.heldBars)))}日`);
  console.log(`  箱割れ   ${losses.length} (${(losses.length / list.length * 100).toFixed(1)}%) 平均 ${mean(losses.map((x) => x.retPct)).toFixed(2)}% / ${Math.round(mean(losses.map((x) => x.heldBars)))}日`);
  console.log(`  時間切れ ${timeouts.length} (${(timeouts.length / list.length * 100).toFixed(1)}%) 平均 ${mean(timeouts.map((x) => x.retPct)).toFixed(2)}%`);
  console.log(`  全体: 平均 ${(mean(list.map((x) => x.retPct)) >= 0 ? "+" : "") + mean(list.map((x) => x.retPct)).toFixed(2)}% / 対日経 ${(mean(list.map((x) => x.excessPct)) >= 0 ? "+" : "") + mean(list.map((x) => x.excessPct)).toFixed(2)}%\n`);
  // 四半期ごとの平均 → 四半期を独立観測として検定
  const byQ = new Map<string, number[]>();
  for (const x of list) { const q = quarterOf(x.entryDate); if (!byQ.has(q)) byQ.set(q, []); byQ.get(q)!.push(x.excessPct); }
  return new Map([...byQ].map(([q, xs]) => [q, mean(xs)]));
}

const passed = trades.filter((x) => x.passed);
const control = trades.filter((x) => !x.passed);
const qPassed = summarize("箱の関門を通った銘柄で、下端反発を買う", passed);
const qControl = summarize("統制群: 箱の関門を通らない銘柄で、同じルール", control);

if (qPassed && qControl) {
  const quarters = [...qPassed.keys()].filter((q) => qControl.has(q)).sort();
  console.log(`📈 四半期ごとの対日経超過 (独立観測として検定)\n`);
  console.log("  四半期    関門通過    統制群      差");
  const diffs: number[] = [], ps: number[] = [];
  for (const q of quarters) {
    const a = qPassed.get(q)!, b = qControl.get(q)!;
    diffs.push(a - b); ps.push(a);
    console.log(`  ${q}   ${(a >= 0 ? "+" : "") + a.toFixed(2)}%`.padEnd(22) + `${(b >= 0 ? "+" : "") + b.toFixed(2)}%`.padEnd(12) + `${(a - b >= 0 ? "+" : "") + (a - b).toFixed(2)}%`);
  }
  const rp = tStat(ps), rd = tStat(diffs);
  console.log(`\n  関門通過の超過:  平均 ${(rp.m >= 0 ? "+" : "") + rp.m.toFixed(2)}%  t=${rp.t.toFixed(2)}  n=${rp.n}四半期`);
  console.log(`  ★ 統制群との差: 平均 ${(rd.m >= 0 ? "+" : "") + rd.m.toFixed(2)}%  t=${rd.t.toFixed(2)}  n=${rd.n}四半期`);
  console.log(`\n  採否 (事前宣言: 差がプラス かつ |t|>=2.5): ${rd.m > 0 && Math.abs(rd.t) >= 2.5 ? "✅ 採用" : "❌ 不採用 — 効果は測れなかった"}`);
}
console.log("");
