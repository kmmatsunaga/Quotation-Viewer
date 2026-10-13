import { NextRequest, NextResponse } from "next/server";
import { BigQuery } from "@google-cloud/bigquery";
import { Readable } from "stream";
import { getAdminDb } from "@/lib/firebase-admin";
import { computeRangeLoop, passesLoopGates, LOOP_GATES, type RangeLoopMetrics } from "@/lib/range-loops";

/**
 * GET /api/cron/range-loops — 📦 箱往復スクリーナーの週次採掘 (土曜 JST 09:30)
 *
 * 2026-10-13: 手動スクリプト (scripts/mine-range-loops.mts) のままで 8/13 から2ヶ月放置され、
 * 朝のブリーフィングが毎日「箱往復が停止」と警告していた。cron に移して自動化する。
 * 計算は同じ src/lib/range-loops.ts (スクリプトとこの cron で同じコード)。
 *
 * Pass A (SQL): 流動性と箱の幅で粗くふるう → Pass B: 通過銘柄の終値系列で全指標を計算。
 * 保存: BQ cavka.range_loops (asOf ごと・冪等) と Firestore meta/range_loops (画面用の最新版)。
 * 認証: Bearer CRON_SECRET または x-api-key MCP_API_KEY。?dry=1 は保存なし。
 */

export const maxDuration = 300;
export const dynamic = "force-dynamic";

const BQ_PROJECT = "booking-data-388605";
const TABLE = `${BQ_PROJECT}.cavka.range_loops`;
const LOOKBACK = 760;

const SCHEMA = [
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

export async function GET(req: NextRequest) {
  const dry = req.nextUrl.searchParams.get("dry") === "1";
  const auth = req.headers.get("authorization");
  const apiKey = req.headers.get("x-api-key");
  const ok =
    (process.env.CRON_SECRET && auth === `Bearer ${process.env.CRON_SECRET}`) ||
    (process.env.MCP_API_KEY && apiKey === process.env.MCP_API_KEY);
  if (!ok) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const startedAt = Date.now();
  try {
    const raw = process.env.BQ_SERVICE_ACCOUNT_JSON;
    if (!raw) throw new Error("BQ_SERVICE_ACCOUNT_JSON is not set");
    const bq = new BigQuery({ projectId: BQ_PROJECT, credentials: JSON.parse(raw) });
    const end = "CURRENT_DATE('Asia/Tokyo')";

    const [rowsA] = await bq.query({
      location: "asia-northeast1",
      query: `
        WITH base AS (
          SELECT ticker, close, turnover FROM \`${BQ_PROJECT}.cavka.daily_features\`
          WHERE date > DATE_SUB(${end}, INTERVAL ${LOOKBACK} DAY) AND date <= ${end}
            AND close IS NOT NULL AND close > 0
        )
        SELECT ticker, COUNT(*) AS bars,
          APPROX_QUANTILES(turnover, 100)[OFFSET(50)] AS medTurnover,
          APPROX_QUANTILES(close, 100)[OFFSET(10)] AS lo,
          APPROX_QUANTILES(close, 100)[OFFSET(90)] AS hi
        FROM base GROUP BY ticker
        HAVING bars >= ${LOOP_GATES.MIN_BARS} AND medTurnover >= 1e8 AND hi > lo
          AND SAFE_DIVIDE(hi, lo) BETWEEN ${1 + LOOP_GATES.MIN_WIDTH_PCT / 100} AND ${1 + LOOP_GATES.MAX_WIDTH_PCT / 100}`,
    });
    const candidates = (rowsA as { ticker: string }[]).map((r) => r.ticker);
    if (candidates.length === 0) return NextResponse.json({ ok: true, candidates: 0, note: "Pass A 該当なし" });

    const [rowsB] = await bq.query({
      location: "asia-northeast1",
      query: `
        SELECT ticker, FORMAT_DATE('%Y-%m-%d', date) AS d, close, sector FROM \`${BQ_PROJECT}.cavka.daily_features\`
        WHERE date > DATE_SUB(${end}, INTERVAL ${LOOKBACK} DAY) AND date <= ${end}
          AND ticker IN UNNEST(@tickers) AND close IS NOT NULL AND close > 0
        ORDER BY ticker, date`,
      params: { tickers: candidates },
    });
    const byTicker = new Map<string, { closes: number[]; sector: string | null }>();
    for (const r of rowsB as { ticker: string; close: number; sector: string | null }[]) {
      let e = byTicker.get(r.ticker);
      if (!e) { e = { closes: [], sector: null }; byTicker.set(r.ticker, e); }
      e.closes.push(r.close);
      if (r.sector) e.sector = r.sector;
    }

    const db = getAdminDb();
    const names = new Map<string, string>();
    try {
      const data = (await db.collection("meta").doc("jpStockMaster").get()).data() ?? {};
      const list = (data.stocks ?? data.list ?? data.entries ?? []) as { ticker?: string; code?: string; name?: string }[];
      for (const s of list) { const t = s.ticker ?? s.code; if (t && s.name) names.set(String(t), s.name); }
    } catch {}

    type Result = RangeLoopMetrics & { ticker: string; name: string; sector: string | null };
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
    const inLoop = passed.filter((p) => p.inLoop), broke = passed.filter((p) => !p.inLoop);
    const asOf = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    const counts = { candidates: candidates.length, evaluated, passed: passed.length, inLoop: inLoop.length, broke: broke.length };
    if (dry) return NextResponse.json({ ok: true, dry: true, asOf, counts, top: inLoop.slice(0, 5).map((p) => `${p.name} (${p.ticker})`) });

    const rows = passed.map((p) => ({
      asOf, lookbackDays: LOOKBACK, ticker: p.ticker, name: p.name, sector: p.sector,
      low: p.low, high: p.high, widthPct: p.widthPct, containedPct: p.containedPct, roundTrips: p.roundTrips,
      amplitudeCv: p.amplitudeCv, durationCv: p.durationCv, meanLegPct: p.meanLegPct, meanLegDays: p.meanLegDays,
      driftBoxes: p.driftBoxes, nowPos: p.nowPos, daysSinceLastTouch: p.daysSinceLastTouch, lastTouch: p.lastTouch,
      inLoop: p.inLoop, loopScore: p.loopScore, bars: p.bars,
    }));
    await bq.query({
      location: "asia-northeast1",
      query: `DELETE FROM \`${TABLE}\` WHERE asOf = DATE(@d) AND lookbackDays = ${LOOKBACK}`,
      params: { d: asOf },
    });
    await new Promise<void>((resolve, reject) => {
      Readable.from([rows.map((r) => JSON.stringify(r)).join("\n")]).pipe(
        bq.dataset("cavka").table("range_loops").createWriteStream({
          sourceFormat: "NEWLINE_DELIMITED_JSON", writeDisposition: "WRITE_APPEND", createDisposition: "CREATE_IF_NEEDED",
          schema: { fields: SCHEMA }, timePartitioning: { type: "DAY", field: "asOf" },
        }),
      ).on("error", reject).on("complete", () => resolve());
    });
    await db.collection("meta").doc("range_loops").set({
      asOf, lookbackDays: LOOKBACK, inLoop: inLoop.slice(0, 40), broke: broke.slice(0, 20),
      counts: { evaluated, passed: passed.length, inLoop: inLoop.length, broke: broke.length },
      gates: LOOP_GATES, updatedAt: new Date().toISOString(),
    });
    return NextResponse.json({ ok: true, asOf, counts, saved: rows.length, elapsedMs: Date.now() - startedAt });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
