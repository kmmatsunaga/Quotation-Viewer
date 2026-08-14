/**
 * 🔬 第2バッチ: C-1 群衆の完成形 / C-2 低ボラティリティ
 *
 *   npx tsx scripts/verify-batch2.mts [--register]
 *
 * 事前宣言: scripts/hypotheses/predeclare-crowding-lowvol-2026-08-14.md
 *
 * ⚠ このバッチは【データを既に覗いた後】の絞り込みなので関門を引き上げてある:
 *    ① |t| >= 3.0 (通常2.5から)
 *    ② 前半と後半で効果が同符号、かつ各半で |t| >= 1.5
 *    ③ 通っても候補どまり。新データ60営業日でのウォークフォワードが最終防衛線
 *
 * --register を付けると、C-1/C-2 と前バッチの惜しかった3本を
 * cavka.walkforward_ledger に登録し、未来 (60営業日後) の自動再評価に載せる。
 */

import { BigQuery } from "@google-cloud/bigquery";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

const T_GATE = 3.0;        // 引き上げた関門
const T_HALF_GATE = 1.5;   // 各半期に要求する最低水準
const SPLIT = "2025-03-01";
const REGISTER = process.argv.includes("--register");

interface Hyp {
  id: string;
  label: string;
  pred: string;
  /** 統制群の条件。省略時は「シグナル非該当」 */
  ctlPred?: string;
  horizon: 5 | 20 | 60;
  expect: "up" | "down";
  note?: string;
}

const HYPS: Hyp[] = [
  {
    id: "C-1", label: "群衆の完成形 (厚い×まだ増えている)",
    pred: "dtcDecile >= 9 AND loanChg5Pct >= 20",
    horizon: 20, expect: "down",
    note: "厚さだけ(H10)でも流入だけ(H11)でもなく、両方揃った状態を機構から定義",
  },
  {
    id: "C-2", label: "低ボラ vs 高ボラ (スプレッド)",
    pred: "volTercile = 1", ctlPred: "volTercile = 3",
    horizon: 60, expect: "up",
    note: "Frazzini-Pedersen の日本株・直近3年での確認",
  },
];

/** 台帳に載せる (判定はしない) 前バッチの惜しかった3本 */
const LEDGER_ONLY: Hyp[] = [
  { id: "H10", label: "買い建てが厚い (上位10%)", pred: "dtcDecile = 10", horizon: 20, expect: "down" },
  { id: "H11", label: "買い残+30%↑ かつ 株価+10%↑", pred: "loanChg5Pct >= 30 AND ret5dPct >= 10", horizon: 20, expect: "down" },
  { id: "H19", label: "脆弱地形 上位 かつ 買い建て厚い", pred: "terrainDecile >= 9 AND dtcDecile >= 9", horizon: 20, expect: "down" },
];

const fwdCol = (h: number) => (h === 5 ? "fwd5" : h === 20 ? "fwd20" : "fwd60");

async function dailyDiffs(h: Hyp, from?: string, to?: string) {
  const f = fwdCol(h.horizon);
  const ctl = h.ctlPred ?? `NOT (${h.pred})`;
  const range = [
    from ? `AND entryDate >= DATE('${from}')` : "",
    to ? `AND entryDate < DATE('${to}')` : "",
  ].join(" ");
  const q = `
    WITH base AS (
      SELECT *,
        NTILE(10) OVER (PARTITION BY entryDate ORDER BY loanDaysToCover) AS dtcDecile,
        NTILE(10) OVER (PARTITION BY entryDate ORDER BY terrainScore)    AS terrainDecile
      FROM \`${P}.margin_panel\`
      WHERE ${f} IS NOT NULL
    ),
    cell AS (
      SELECT entryDate, sizeTercile,
        AVG(IF(${h.pred}, ${f}, NULL)) AS sigMean, COUNTIF(${h.pred}) AS sigN,
        AVG(IF(${ctl},    ${f}, NULL)) AS ctlMean, COUNTIF(${ctl})    AS ctlN
      FROM base
      WHERE TRUE ${range}
      GROUP BY entryDate, sizeTercile
    )
    SELECT FORMAT_DATE('%Y-%m-%d', entryDate) AS d,
           SAFE_DIVIDE(SUM(sigN * (sigMean - ctlMean)), SUM(sigN)) AS diff,
           SUM(sigN) AS n
    FROM cell
    WHERE sigN > 0 AND ctlN >= 20 AND sigMean IS NOT NULL AND ctlMean IS NOT NULL
    GROUP BY entryDate HAVING diff IS NOT NULL ORDER BY entryDate
  `;
  const [rows] = await bq.query(q);
  return rows as { d: string; diff: number; n: number }[];
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
function tOf(xs: number[]): number {
  if (xs.length < 3) return 0;
  const m = mean(xs);
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
  return sd === 0 ? 0 : m / (sd / Math.sqrt(xs.length));
}
/** 位相をずらした非重複サブサンプルで t を求め、その中央値を採る */
function phasedT(diffs: number[], H: number): number {
  const ts: number[] = [];
  for (let off = 0; off < H; off++) {
    const sub: number[] = [];
    for (let i = off; i < diffs.length; i += H) sub.push(diffs[i]);
    if (sub.length >= 5) ts.push(tOf(sub));
  }
  return ts.length ? median(ts) : 0;
}

async function evaluate(h: Hyp) {
  const all = await dailyDiffs(h);
  const h1 = await dailyDiffs(h, undefined, SPLIT);
  const h2 = await dailyDiffs(h, SPLIT);
  if (all.length < 30) return null;
  const d = all.map((r) => r.diff);
  const effect = mean(d), med = median(d), t = phasedT(d, h.horizon);
  const e1 = h1.length >= 10 ? mean(h1.map((r) => r.diff)) : NaN;
  const t1 = h1.length >= 10 ? phasedT(h1.map((r) => r.diff), h.horizon) : NaN;
  const e2 = h2.length >= 10 ? mean(h2.map((r) => r.diff)) : NaN;
  const t2 = h2.length >= 10 ? phasedT(h2.map((r) => r.diff), h.horizon) : NaN;
  const dirOk = h.expect === "up" ? effect > 0 : effect < 0;
  const halvesOk =
    isFinite(e1) && isFinite(e2) &&
    Math.sign(e1) === Math.sign(e2) && Math.sign(e1) === Math.sign(effect) &&
    Math.abs(t1) >= T_HALF_GATE && Math.abs(t2) >= T_HALF_GATE;
  const pass = dirOk && Math.abs(t) >= T_GATE && halvesOk;
  return {
    ...h, effect, med, t, days: all.length,
    trades: all.reduce((a, r) => a + Number(r.n), 0),
    e1, t1, e2, t2, dirOk, halvesOk, pass,
  };
}

console.log(`🔬 第2バッチ検定  関門: |t| >= ${T_GATE} かつ 前後半が同符号で各|t| >= ${T_HALF_GATE}`);
console.log(`   (データを覗いた後の絞り込みのため、通常の 2.5 から引き上げてある)\n`);

const results = [];
for (const h of [...HYPS, ...LEDGER_ONLY]) {
  const r = await evaluate(h);
  if (!r) { console.log(`  ${h.id} 観測日不足`); continue; }
  results.push(r);
  const arrow = h.expect === "up" ? "↑予測" : "↓予測";
  const tag = HYPS.some((x) => x.id === h.id) ? "" : " [参考:前バッチ]";
  console.log(`  ${r.id} ${r.label}${tag}`);
  console.log(`     ${arrow}  全期間 平均 ${(r.effect >= 0 ? "+" : "") + r.effect.toFixed(3)}%  中央 ${(r.med >= 0 ? "+" : "") + r.med.toFixed(3)}%  t=${r.t.toFixed(2)}  (${r.days}日 / 延べ${r.trades.toLocaleString()}件)`);
  console.log(`     前半 ${(r.e1 >= 0 ? "+" : "") + r.e1.toFixed(3)}% (t=${r.t1.toFixed(2)})  /  後半 ${(r.e2 >= 0 ? "+" : "") + r.e2.toFixed(3)}% (t=${r.t2.toFixed(2)})  ` +
    `${r.halvesOk ? "✓期間一致" : "✗期間不一致"}`);
  console.log(`     判定: ${r.pass ? "✅ 候補として採用 (ウォークフォワード待ち)" : "— 不採用"}${r.note ? `\n     注: ${r.note}` : ""}`);
  console.log("");
}

// ── C-2 の参考値: 業種を揃えた版 (判定には使わない) ──
const c2 = HYPS.find((h) => h.id === "C-2")!;
const [secRows] = await bq.query(`
  WITH cell AS (
    SELECT entryDate, sector,
      AVG(IF(volTercile = 1, fwd60, NULL)) AS lo, COUNTIF(volTercile = 1) AS loN,
      AVG(IF(volTercile = 3, fwd60, NULL)) AS hi, COUNTIF(volTercile = 3) AS hiN
    FROM \`${P}.margin_panel\`
    WHERE fwd60 IS NOT NULL AND sector IS NOT NULL
    GROUP BY entryDate, sector
  )
  SELECT FORMAT_DATE('%Y-%m-%d', entryDate) AS d,
         SAFE_DIVIDE(SUM(loN * (lo - hi)), SUM(loN)) AS diff
  FROM cell WHERE loN >= 2 AND hiN >= 2 AND lo IS NOT NULL AND hi IS NOT NULL
  GROUP BY entryDate HAVING diff IS NOT NULL ORDER BY entryDate
`);
const secDiffs = (secRows as { d: string; diff: number }[]).map((r) => r.diff);
if (secDiffs.length >= 30) {
  console.log(`  📎 C-2 参考値 (業種を揃えた版・判定には使わない)`);
  console.log(`     平均 ${(mean(secDiffs) >= 0 ? "+" : "") + mean(secDiffs).toFixed(3)}%  t=${phasedT(secDiffs, c2.horizon).toFixed(2)}  (${secDiffs.length}日)`);
  console.log(`     ※ 低ボラ銘柄は電力・鉄道・通信に偏るため、業種内で比べるとどうかを見るもの\n`);
}

// ── ウォークフォワード台帳への登録 ──
if (REGISTER) {
  const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const rows = results.map((r) => ({
    registeredAt: today,
    id: r.id,
    label: r.label,
    pred: r.pred,
    ctlPred: r.ctlPred ?? null,
    horizon: r.horizon,
    expect: r.expect,
    inSampleEffect: Math.round(r.effect * 1000) / 1000,
    inSampleT: Math.round(r.t * 100) / 100,
    inSamplePass: r.pass,
    // 新データが先行き期間ぶん貯まってから評価する
    evaluateAfter: new Date(Date.now() + (r.horizon + 10) * 1.5 * 86400000).toISOString().slice(0, 10),
    status: "pending",
  }));
  const schema = [
    { name: "registeredAt", type: "DATE" }, { name: "id", type: "STRING" },
    { name: "label", type: "STRING" }, { name: "pred", type: "STRING" },
    { name: "ctlPred", type: "STRING" }, { name: "horizon", type: "INTEGER" },
    { name: "expect", type: "STRING" },
    { name: "inSampleEffect", type: "FLOAT" }, { name: "inSampleT", type: "FLOAT" },
    { name: "inSamplePass", type: "BOOLEAN" },
    { name: "evaluateAfter", type: "DATE" }, { name: "status", type: "STRING" },
  ];
  const [ex] = await bq.dataset("cavka").table("walkforward_ledger").exists();
  if (ex) await bq.query(`DELETE FROM \`${P}.walkforward_ledger\` WHERE registeredAt = DATE('${today}')`);
  const { writeFileSync, unlinkSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");
  const tmp = join(tmpdir(), `wf-${Date.now()}.ndjson`);
  writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join("\n"), "utf-8");
  try {
    await bq.dataset("cavka").table("walkforward_ledger").load(tmp, {
      sourceFormat: "NEWLINE_DELIMITED_JSON", writeDisposition: "WRITE_APPEND",
      createDisposition: "CREATE_IF_NEEDED", schema: { fields: schema },
      timePartitioning: { type: "DAY", field: "registeredAt" },
    });
  } finally { try { unlinkSync(tmp); } catch {} }
  console.log(`📒 ウォークフォワード台帳に ${rows.length}本を登録 (cavka.walkforward_ledger)`);
  for (const r of rows) console.log(`     ${r.id} — ${r.evaluateAfter} 以降に新データで再評価`);
  console.log(`   ※ 再評価の判定は「効果が同符号 かつ |t| >= 2.0」(新データは覗いていないため通常水準)`);
}
console.log("");
