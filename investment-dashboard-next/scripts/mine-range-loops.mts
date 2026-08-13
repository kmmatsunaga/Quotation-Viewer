/**
 * 📦 箱往復スクリーナー — 全上場銘柄から「同じ動きを繰り返している銘柄」を採掘
 *
 *   npx tsx scripts/mine-range-loops.mts [lookbackDays] [--asof=YYYY-MM-DD] [--save]
 *
 *   例: npx tsx scripts/mine-range-loops.mts            # 直近2年で採掘して表示のみ
 *       npx tsx scripts/mine-range-loops.mts 760 --save # BQ+Firestore に保存
 *       npx tsx scripts/mine-range-loops.mts 500 --asof=2025-08-01  # 過去時点で採掘 (検証用)
 *
 * 二段構え:
 *   Pass A (BQ SQL): 流動性と箱の幅だけで粗くふるう。安い。
 *   Pass B (JS):     通過銘柄の終値系列を引き、src/lib/range-loops.ts で全指標を計算。
 *                    スクリーナーと検証スクリプトが【同じ計算コード】を使うための構成。
 *
 * コスト: date パーティションで2年ぶんに限定し、列も ticker/date/close/turnover のみ。
 *         1回あたり数十MB (無料枠1TB/月に対して誤差)。
 *
 * 冪等性: --save は asOf 日付をキーに BQ へ追記 (同日ぶんは事前に削除)、
 *         Firestore meta/range_loops は最新版で上書き。
 */

import { readFileSync, writeFileSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BigQuery } from "@google-cloud/bigquery";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { computeRangeLoop, passesLoopGates, LOOP_GATES, type RangeLoopMetrics } from "../src/lib/range-loops";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const TABLE = `${BQ_PROJECT}.cavka.range_loops`;

const args = process.argv.slice(2);
const lookbackDays = Number(args.find((a) => /^\d+$/.test(a)) ?? 760);
const asOf = args.find((a) => a.startsWith("--asof="))?.slice(7) ?? null;
const doSave = args.includes("--save");

const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

const endExpr = asOf ? `DATE('${asOf}')` : `CURRENT_DATE('Asia/Tokyo')`;

console.log(`📦 箱往復スクリーナー  窓=${lookbackDays}日  基準日=${asOf ?? "今日"}  保存=${doSave ? "する" : "しない"}`);

// ── Pass A: 流動性 + 箱の幅で粗くふるう ──
const qA = `
  WITH base AS (
    SELECT ticker, close, turnover
    FROM \`${BQ_PROJECT}.cavka.daily_features\`
    WHERE date > DATE_SUB(${endExpr}, INTERVAL ${lookbackDays} DAY)
      AND date <= ${endExpr}
      AND close IS NOT NULL AND close > 0
  )
  SELECT
    ticker,
    COUNT(*) AS bars,
    APPROX_QUANTILES(turnover, 100)[OFFSET(50)] AS medTurnover,
    APPROX_QUANTILES(close, 100)[OFFSET(10)] AS lo,
    APPROX_QUANTILES(close, 100)[OFFSET(90)] AS hi
  FROM base
  GROUP BY ticker
  HAVING bars >= ${LOOP_GATES.MIN_BARS}
     AND medTurnover >= 1e8
     AND hi > lo
     AND SAFE_DIVIDE(hi, lo) BETWEEN ${1 + LOOP_GATES.MIN_WIDTH_PCT / 100} AND ${1 + LOOP_GATES.MAX_WIDTH_PCT / 100}
`;

const [rowsA] = await bq.query(qA);
const candidates = (rowsA as { ticker: string }[]).map((r) => r.ticker);
console.log(`  Pass A: ${candidates.length}銘柄が流動性と箱幅の条件を通過`);
if (candidates.length === 0) { console.log("該当なし"); process.exit(0); }

// ── Pass B: 通過銘柄の終値系列を引いて全指標を計算 ──
const qB = `
  SELECT ticker, FORMAT_DATE('%Y-%m-%d', date) AS d, close, sector
  FROM \`${BQ_PROJECT}.cavka.daily_features\`
  WHERE date > DATE_SUB(${endExpr}, INTERVAL ${lookbackDays} DAY)
    AND date <= ${endExpr}
    AND ticker IN UNNEST(@tickers)
    AND close IS NOT NULL AND close > 0
  ORDER BY ticker, date
`;
const [rowsB] = await bq.query({ query: qB, params: { tickers: candidates } });
type RowB = { ticker: string; d: string; close: number; sector: string | null };

const byTicker = new Map<string, { closes: number[]; sector: string | null; lastDate: string }>();
for (const r of rowsB as RowB[]) {
  let e = byTicker.get(r.ticker);
  if (!e) { e = { closes: [], sector: null, lastDate: r.d }; byTicker.set(r.ticker, e); }
  e.closes.push(r.close);
  if (r.sector) e.sector = r.sector;
  e.lastDate = r.d;
}
console.log(`  Pass B: ${byTicker.size}銘柄 / ${(rowsB as RowB[]).length.toLocaleString()}行を取得`);

// ── 銘柄名 (Firestore の銘柄マスタ) ──
const names = new Map<string, string>();
try {
  let raw = readFileSync("./.env.local", "utf-8").match(/FIREBASE_SERVICE_ACCOUNT_KEY=(.+)/)![1].trim();
  if ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"'))) raw = raw.slice(1, -1);
  initializeApp({ credential: cert(JSON.parse(raw)) });
  const snap = await getFirestore().collection("meta").doc("jpStockMaster").get();
  const data = snap.data() ?? {};
  const list = (data.stocks ?? data.list ?? data.entries ?? []) as { ticker?: string; code?: string; name?: string }[];
  for (const s of list) {
    const t = s.ticker ?? s.code;
    if (t && s.name) names.set(String(t), s.name);
  }
  console.log(`  銘柄名: ${names.size}件を読み込み`);
} catch (e) {
  console.warn(`  ⚠ 銘柄名の読み込みに失敗 (ティッカーのみで続行): ${(e as Error).message}`);
}

// ── 指標計算 + 関門 ──
interface Result extends RangeLoopMetrics { ticker: string; name: string; sector: string | null }
const passed: Result[] = [];
let evaluated = 0;
for (const [ticker, e] of byTicker) {
  const m = computeRangeLoop(e.closes);
  if (!m) continue;
  evaluated++;
  if (!passesLoopGates(m)) continue;
  passed.push({ ...m, ticker, name: names.get(ticker) ?? ticker, sector: e.sector });
}
passed.sort((a, b) => b.loopScore - a.loopScore);

const inLoop = passed.filter((p) => p.inLoop);
const broke = passed.filter((p) => !p.inLoop);

console.log(`\n📊 結果: ${evaluated}銘柄を評価 → 関門通過 ${passed.length}銘柄 (うち いま箱の中 ${inLoop.length} / 箱の外 ${broke.length})\n`);

function show(list: Result[], label: string, n = 15) {
  if (list.length === 0) { console.log(`【${label}】該当なし\n`); return; }
  console.log(`【${label}】上位${Math.min(n, list.length)}件`);
  console.log("  score  銘柄                        箱          幅   往復  揃い  ドリフト  いま  片道");
  for (const p of list.slice(0, n)) {
    console.log(
      `  ${String(p.loopScore).padStart(5)}  ${(p.name.slice(0, 12) + " (" + p.ticker + ")").padEnd(22)} ` +
      `${Math.round(p.low)}〜${Math.round(p.high)}`.padEnd(12) +
      `${String(p.widthPct).padStart(4)}% ${String(p.roundTrips).padStart(4)}回 ` +
      `${String(p.amplitudeCv ?? "—").padStart(4)} ${(p.driftBoxes >= 0 ? "+" : "") + p.driftBoxes}`.padEnd(9) +
      ` ${String(Math.round(p.nowPos)).padStart(4)}% ${p.meanLegPct ?? "—"}%/${p.meanLegDays ?? "—"}日`,
    );
  }
  console.log("");
}
show(inLoop, "いまも箱の中にいる (本命)");
show(broke, "箱を抜けた (ブレイク側)", 8);

// ── 保存 ──
if (doSave) {
  const asOfDate = asOf ?? new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const rows = passed.map((p) => ({
    asOf: asOfDate,
    lookbackDays,
    ticker: p.ticker,
    name: p.name,
    sector: p.sector,
    low: p.low, high: p.high,
    widthPct: p.widthPct,
    containedPct: p.containedPct,
    roundTrips: p.roundTrips,
    amplitudeCv: p.amplitudeCv,
    durationCv: p.durationCv,
    meanLegPct: p.meanLegPct,
    meanLegDays: p.meanLegDays,
    driftBoxes: p.driftBoxes,
    nowPos: p.nowPos,
    daysSinceLastTouch: p.daysSinceLastTouch,
    lastTouch: p.lastTouch,
    inLoop: p.inLoop,
    loopScore: p.loopScore,
    bars: p.bars,
  }));

  const schema = [
    { name: "asOf", type: "DATE" }, { name: "lookbackDays", type: "INTEGER" },
    { name: "ticker", type: "STRING" }, { name: "name", type: "STRING" }, { name: "sector", type: "STRING" },
    { name: "low", type: "FLOAT" }, { name: "high", type: "FLOAT" },
    { name: "widthPct", type: "FLOAT" }, { name: "containedPct", type: "FLOAT" },
    { name: "roundTrips", type: "FLOAT" }, { name: "amplitudeCv", type: "FLOAT" },
    { name: "durationCv", type: "FLOAT" }, { name: "meanLegPct", type: "FLOAT" },
    { name: "meanLegDays", type: "INTEGER" }, { name: "driftBoxes", type: "FLOAT" },
    { name: "nowPos", type: "FLOAT" }, { name: "daysSinceLastTouch", type: "INTEGER" },
    { name: "lastTouch", type: "STRING" }, { name: "inLoop", type: "BOOLEAN" },
    { name: "loopScore", type: "FLOAT" }, { name: "bars", type: "INTEGER" },
  ];

  const [exists] = await bq.dataset("cavka").table("range_loops").exists();
  if (!exists) {
    await bq.dataset("cavka").createTable("range_loops", {
      schema, timePartitioning: { type: "DAY", field: "asOf" },
    });
    console.log("  BQ: range_loops テーブルを作成");
  } else {
    // 同じ基準日を二重に入れない (再実行しても壊れないように)
    await bq.query(`DELETE FROM \`${TABLE}\` WHERE asOf = DATE('${asOfDate}') AND lookbackDays = ${lookbackDays}`);
  }
  // ストリーミングINSERTはDDL直後にスキーマ伝播で落ちる事故があったため load ジョブを使う。
  // load() は Buffer を受け付けないので、他のバックフィル同様に一時 NDJSON を経由する。
  const tmp = join(tmpdir(), `range-loops-${Date.now()}.ndjson`);
  writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join("\n"), "utf-8");
  try {
    await bq.dataset("cavka").table("range_loops").load(tmp, {
      sourceFormat: "NEWLINE_DELIMITED_JSON",
      writeDisposition: "WRITE_APPEND",
      createDisposition: "CREATE_IF_NEEDED",
      schema: { fields: schema },   // ファイル経由の load は fields 包みが必要
    });
  } finally {
    try { unlinkSync(tmp); } catch { /* 消せなくても実害なし */ }
  }
  console.log(`  ✅ BQ ${TABLE} に ${rows.length}行を保存 (asOf=${asOfDate})`);

  if (!asOf) {
    await getFirestore().collection("meta").doc("range_loops").set({
      asOf: asOfDate,
      lookbackDays,
      inLoop: inLoop.slice(0, 40),
      broke: broke.slice(0, 20),
      counts: { evaluated, passed: passed.length, inLoop: inLoop.length, broke: broke.length },
      gates: LOOP_GATES,
      updatedAt: new Date().toISOString(),
    });
    console.log(`  ✅ Firestore meta/range_loops を更新`);
  }
}

console.log("完了");
