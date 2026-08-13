/**
 * 🔬 H01-H03: PEAD (決算後ドリフト) の日本株での検定
 *
 *   npx tsx scripts/verify-pead.mts [horizonBars]
 *
 * 事前宣言 (scripts/hypotheses/predeclare-supply-demand-2026-08.md) の H01-H03:
 *   H01 決算翌日に大きく上ギャップ → その後60営業日で市場に優位
 *   H02 決算翌日に大きく下ギャップ → その後60営業日で市場に劣後
 *   H03 上記の効果は小型株でより強い
 *
 * 発表日の特定 (fetch-earnings-dates.mts が四半期末日しか持たないため):
 *   四半期末 +15〜+75営業日の窓で【出来高比が最大の日】を発表日とみなす。
 *   出来高比 < 2.0 なら特定失敗として捨てる (静かな決算は拾えないが、誤爆よりまし)。
 *
 * PEAD の本来の定義はサプライズの符号でドリフトを見るものなので、
 *   (a) 株価の反応 (ギャップ) で分ける版
 *   (b) 本物の EPS サプライズ率で分ける版
 * の両方を出す。(b) が本来の PEAD、(a) は実務で使いやすい形。
 *
 * 統計: 決算は季節に固まるため、イベントを【四半期ごとに平均】し、
 *       四半期を独立観測として検定する。統制群 = 同じ日の全銘柄。
 */

import { BigQuery } from "@google-cloud/bigquery";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

const HORIZON = Number(process.argv[2] ?? 60);
const MIN_VOL_RATIO = 2.0;    // 発表日と認めるのに必要な出来高比
const GAP_BIG = 5;            // 「大きなギャップ」の閾値 % (事前宣言どおり)
const SURPRISE_BIG = 10;      // 「大きなサプライズ」の閾値 %

console.log(`🔬 PEAD検定 (先行き${HORIZON}営業日)  発表日は四半期末+15〜75日の出来高最大日で特定\n`);

// ── 1. 営業日カレンダーと日経 ──
const [calRows] = await bq.query(`
  SELECT FORMAT_DATE('%Y-%m-%d', date) AS d, ANY_VALUE(nikkeiChangePct) AS nk
  FROM \`${BQ_PROJECT}.cavka.daily_features\`
  WHERE date >= DATE_SUB(CURRENT_DATE('Asia/Tokyo'), INTERVAL 900 DAY)
  GROUP BY d ORDER BY d
`);
const cal = calRows as { d: string; nk: number | null }[];
const dateIdx = new Map<string, number>();
cal.forEach((r, i) => dateIdx.set(r.d, i));
const nkLevel: number[] = [];
let lv = 100;
for (const r of cal) { lv *= 1 + (r.nk ?? 0) / 100; nkLevel.push(lv); }

// ── 2. 決算 (四半期末 + サプライズ) ──
const [eRows] = await bq.query(`
  SELECT FORMAT_DATE('%Y-%m-%d', date) AS qEnd, ticker, surprisePct
  FROM \`${BQ_PROJECT}.cavka.earnings_dates\`
`);
const earnings = eRows as { qEnd: string; ticker: string; surprisePct: number | null }[];
console.log(`  決算イベント: ${earnings.length}件 / ${new Set(earnings.map((e) => e.ticker)).size}銘柄`);

// ── 3. 価格・出来高パネル (対象銘柄ぶんだけ) ──
const tickers = [...new Set(earnings.map((e) => e.ticker))];
const [pRows] = await bq.query({
  query: `
    SELECT ticker, FORMAT_DATE('%Y-%m-%d', date) AS d, close, gapPct, volumeRatio
    FROM \`${BQ_PROJECT}.cavka.daily_features\`
    WHERE date >= DATE_SUB(CURRENT_DATE('Asia/Tokyo'), INTERVAL 900 DAY)
      AND ticker IN UNNEST(@t)
    ORDER BY ticker, date
  `,
  params: { t: tickers },
});
type P = { ticker: string; d: string; close: number; gapPct: number | null; volumeRatio: number | null };
const panel = new Map<string, { idx: number[]; close: number[]; gap: (number | null)[]; vr: (number | null)[] }>();
for (const r of pRows as P[]) {
  const mi = dateIdx.get(r.d);
  if (mi == null) continue;
  let e = panel.get(r.ticker);
  if (!e) { e = { idx: [], close: [], gap: [], vr: [] }; panel.set(r.ticker, e); }
  e.idx.push(mi); e.close.push(r.close); e.gap.push(r.gapPct); e.vr.push(r.volumeRatio);
}
console.log(`  価格パネル: ${panel.size}銘柄 / ${(pRows as P[]).length.toLocaleString()}行`);

// ── 3.5 規模の区分 (統制群を規模でも揃えるため、先に用意する) ──
// 2024-2026は小型株が大きく劣後した期間。規模を揃えない統制群と比べると、
// 「小型株だから負けた」を「決算だから負けた」と誤読する。
const [szRows] = await bq.query({
  query: `SELECT ticker, APPROX_QUANTILES(turnover,100)[OFFSET(50)] AS medTurn
          FROM \`${BQ_PROJECT}.cavka.daily_features\`
          WHERE date >= DATE_SUB(CURRENT_DATE('Asia/Tokyo'), INTERVAL 400 DAY)
            AND ticker IN UNNEST(@t) GROUP BY ticker`,
  params: { t: tickers },
});
const turnMap = new Map((szRows as { ticker: string; medTurn: number }[]).map((r) => [r.ticker, r.medTurn]));
const turnsSorted = [...turnMap.values()].sort((a, b) => a - b);
const medAll = turnsSorted[Math.floor(turnsSorted.length / 2)];
const isSmall = (t: string) => (turnMap.get(t) ?? 0) < medAll;
console.log(`  規模の分割: 売買代金 中央値 ${(medAll / 1e8).toFixed(1)}億円で2分割\n`);

// ── 4. 統制群の基準: 各日の全銘柄平均フォワード超過 ──
// 「決算銘柄が上がった」のか「その時期は全部上がった」のかを分離する。
// 統制群は2種類作る。ここが今回の肝。
//   A: 全ての日 (素朴な統制)
//   B: 出来高比が MIN_VOL_RATIO 以上の日だけ ← 本命
// 発表日を「出来高最大の日」として特定している以上、統制群も同じ選び方をしないと
// 「決算の効果」ではなく「出来高急増後の反落」を測ってしまう。
// C はさらに規模でも揃える (キー = "日付インデックス:S|L")
const ctlSum = new Map<number, { s: number; n: number }>();
const ctlVol = new Map<number, { s: number; n: number }>();
const ctlVolSize = new Map<string, { s: number; n: number }>();
for (const [tk, e] of panel) {
  const sizeTag = isSmall(tk) ? "S" : "L";
  // 二本指ポインタ (findIndex を毎回回すと 5億回オーダーになる)
  let f = 0;
  for (let k = 0; k + 1 < e.idx.length; k++) {
    if (f < k) f = k;
    while (f < e.idx.length && e.idx[f] < e.idx[k] + HORIZON) f++;
    const fwdPos = f < e.idx.length ? f : -1;
    if (fwdPos < 0) continue;
    const ret = (e.close[fwdPos] / e.close[k] - 1) * 100;
    const mkt = (nkLevel[e.idx[fwdPos]] / nkLevel[e.idx[k]] - 1) * 100;
    const ex = ret - mkt;
    const c = ctlSum.get(e.idx[k]) ?? { s: 0, n: 0 };
    c.s += ex; c.n++; ctlSum.set(e.idx[k], c);
    if ((e.vr[k] ?? 0) >= MIN_VOL_RATIO) {
      const v = ctlVol.get(e.idx[k]) ?? { s: 0, n: 0 };
      v.s += ex; v.n++; ctlVol.set(e.idx[k], v);
      const sk = `${e.idx[k]}:${sizeTag}`;
      const vs = ctlVolSize.get(sk) ?? { s: 0, n: 0 };
      vs.s += ex; vs.n++; ctlVolSize.set(sk, vs);
    }
  }
}

// ── 5. 発表日の特定 + ドリフト測定 ──
interface Ev {
  ticker: string; annDate: string; annIdx: number;
  gapPct: number; volRatio: number; surprisePct: number | null;
  excessPct: number; ctlExcess: number; ctlVolExcess: number; ctlSizeExcess: number;
}
const events: Ev[] = [];
const offsets: number[] = [];   // 四半期末から特定日までの営業日数 (特定の質を測る)
let noPanel = 0, notFound = 0, noFwd = 0;

for (const e of earnings) {
  const p = panel.get(e.ticker);
  if (!p) { noPanel++; continue; }
  const qi = dateIdx.get(e.qEnd) ?? cal.findIndex((c) => c.d >= e.qEnd);
  if (qi < 0) { notFound++; continue; }

  // 四半期末 +15〜+75営業日の窓で出来高比が最大の日
  let best = -1, bestVr = 0;
  for (let k = 0; k < p.idx.length; k++) {
    const off = p.idx[k] - qi;
    if (off < 15 || off > 75) continue;
    const vr = p.vr[k] ?? 0;
    if (vr > bestVr) { bestVr = vr; best = k; }
  }
  if (best < 0 || bestVr < MIN_VOL_RATIO) { notFound++; continue; }

  const fwdPos = p.idx.findIndex((v) => v >= p.idx[best] + HORIZON);
  if (fwdPos < 0) { noFwd++; continue; }

  const ret = (p.close[fwdPos] / p.close[best] - 1) * 100;
  const mkt = (nkLevel[p.idx[fwdPos]] / nkLevel[p.idx[best]] - 1) * 100;
  const ctl = ctlSum.get(p.idx[best]);
  const ctlV = ctlVol.get(p.idx[best]);

  offsets.push(p.idx[best] - qi);
  events.push({
    ticker: e.ticker, annDate: cal[p.idx[best]].d, annIdx: p.idx[best],
    gapPct: p.gap[best] ?? 0, volRatio: bestVr, surprisePct: e.surprisePct,
    excessPct: ret - mkt,
    ctlExcess: ctl && ctl.n > 0 ? ctl.s / ctl.n : 0,
    ctlVolExcess: ctlV && ctlV.n >= 5 ? ctlV.s / ctlV.n : (ctl && ctl.n > 0 ? ctl.s / ctl.n : 0),
    ctlSizeExcess: (() => {
      const vs = ctlVolSize.get(`${p.idx[best]}:${isSmall(e.ticker) ? "S" : "L"}`);
      if (vs && vs.n >= 5) return vs.s / vs.n;
      return ctlV && ctlV.n >= 5 ? ctlV.s / ctlV.n : 0;
    })(),
  });
}

console.log(`  発表日を特定できたイベント: ${events.length}件 (パネル無 ${noPanel} / 特定失敗 ${notFound} / 先行き不足 ${noFwd})\n`);
if (events.length < 100) { console.log("⚠ イベントが少なすぎます"); process.exit(0); }

// 特定した発表日の妥当性チェック
const gapsAbs = events.map((e) => Math.abs(e.gapPct)).sort((a, b) => a - b);
console.log(`  【特定の妥当性】出来高比 中央値 ${events.map((e) => e.volRatio).sort((a, b) => a - b)[Math.floor(events.length / 2)].toFixed(1)}倍`);
console.log(`                 |ギャップ| 中央値 ${gapsAbs[Math.floor(events.length / 2)].toFixed(2)}%  (決算日らしさの傍証)`);

// 特定日が四半期末から何営業日後に集まるか。
// 日本の決算発表は期末+30〜45営業日に集中するはずなので、そこに山が立てば特定は成功。
// 平坦なら「出来高が跳ねた日を拾っただけ」= 決算日ではない可能性が高い。
const hist = new Map<number, number>();
for (const o of offsets) { const b = Math.floor(o / 5) * 5; hist.set(b, (hist.get(b) ?? 0) + 1); }
console.log(`  【特定日の分布】四半期末から何営業日後か (5日刻み)`);
for (const b of [...hist.keys()].sort((a, b2) => a - b2)) {
  const n = hist.get(b)!;
  console.log(`    +${String(b).padStart(2)}〜${String(b + 4).padStart(2)}日: ${"█".repeat(Math.round(n / events.length * 120)).padEnd(28)} ${n} (${(n / events.length * 100).toFixed(1)}%)`);
}
console.log("");

// ── 6. 集計 ──
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
function tStat(xs: number[]) {
  const n = xs.length, m = mean(xs);
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1));
  return { m, t: sd === 0 ? 0 : m / (sd / Math.sqrt(n)), n };
}
const quarterOf = (d: string) => `${d.slice(0, 4)}Q${Math.floor((Number(d.slice(5, 7)) - 1) / 3) + 1}`;

/** 四半期ごとに「群の平均 − 統制群の平均」を出し、四半期を独立観測として検定 */
function judge(label: string, sel: (e: Ev) => boolean) {
  const list = events.filter(sel);
  if (list.length < 30) { console.log(`  ${label.padEnd(34)} イベント不足 (${list.length}件)`); return; }
  const byQ = new Map<string, { a: number[]; v: number[]; s: number[] }>();
  for (const e of list) {
    const q = quarterOf(e.annDate);
    if (!byQ.has(q)) byQ.set(q, { a: [], v: [], s: [] });
    byQ.get(q)!.a.push(e.excessPct);
    byQ.get(q)!.v.push(e.ctlVolExcess);
    byQ.get(q)!.s.push(e.ctlSizeExcess);
  }
  const valid = [...byQ.values()].filter((v) => v.a.length >= 5);
  if (valid.length < 3) { console.log(`  ${label.padEnd(30)} 四半期数不足 (${valid.length})`); return; }
  const rB = tStat(valid.map((v) => mean(v.a) - mean(v.v)));   // 出来高を揃えた統制
  const rC = tStat(valid.map((v) => mean(v.a) - mean(v.s)));   // 出来高+規模を揃えた統制 (本命)
  const verdict = Math.abs(rC.t) >= 2.5 ? (rC.m > 0 ? "✅優位" : "✅劣後") : "—";
  console.log(
    `  ${label.padEnd(30)} n=${String(list.length).padStart(5)}  ` +
    `出来高揃え ${(rB.m >= 0 ? "+" : "") + rB.m.toFixed(2)}%(t=${rB.t.toFixed(1)})  ` +
    `★出来高+規模揃え ${(rC.m >= 0 ? "+" : "") + rC.m.toFixed(2)}% t=${rC.t.toFixed(2)} (${rC.n}Q)  ${verdict}`,
  );
}

console.log(`📊 H01/H02: 株価の反応 (ギャップ) で分ける\n`);
judge(`上ギャップ +${GAP_BIG}%以上 [H01]`, (e) => e.gapPct >= GAP_BIG);
judge(`下ギャップ -${GAP_BIG}%以下 [H02]`, (e) => e.gapPct <= -GAP_BIG);
judge(`ギャップ小 (±2%以内)`, (e) => Math.abs(e.gapPct) <= 2);
judge(`全決算イベント`, () => true);

console.log(`\n📊 本来のPEAD: 実際のEPSサプライズで分ける\n`);
const withSurprise = events.filter((e) => e.surprisePct != null);
console.log(`  (サプライズ率が取れたのは ${withSurprise.length}件)`);
judge(`サプライズ +${SURPRISE_BIG}%以上`, (e) => (e.surprisePct ?? 0) >= SURPRISE_BIG);
judge(`サプライズ -${SURPRISE_BIG}%以下`, (e) => (e.surprisePct ?? 0) <= -SURPRISE_BIG);

console.log(`\n📊 H03: 効果は小型株で強いか (統制群も同じ規模で揃えてある)\n`);
judge(`上ギャップ × 小型`, (e) => e.gapPct >= GAP_BIG && isSmall(e.ticker));
judge(`上ギャップ × 大型`, (e) => e.gapPct >= GAP_BIG && !isSmall(e.ticker));
judge(`下ギャップ × 小型`, (e) => e.gapPct <= -GAP_BIG && isSmall(e.ticker));
judge(`下ギャップ × 大型`, (e) => e.gapPct <= -GAP_BIG && !isSmall(e.ticker));

console.log(`\n  判定基準 (事前宣言): |t| >= 2.5 かつ 統制群との差が予測方向`);
console.log(`  ⚠ 20本同時検定のバッチなので、単発の t=2.5 は偶然でも出うる点に注意\n`);
