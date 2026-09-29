import { NextRequest, NextResponse } from "next/server";
import { BigQuery } from "@google-cloud/bigquery";
import { NIKKEI225 } from "@/lib/nikkei225";
import { STOCK_LIST } from "@/lib/stock-list";
import { getCachedJpStocks } from "@/lib/jp-stocks-cache";
// セクターは meta/industry_map (1,846銘柄/130業種) を使う。
// 旧 jp-themes は25分類・139銘柄しか無く、実測カバー率3.1%でセクター相対が
// ほぼ機能していなかった (2026-08-04 に判明し全銘柄業種へ差し替え)
import { getAdminDb } from "@/lib/firebase-admin";
import { computeGaugeFromRows, type RegimePoint } from "@/lib/regime-gauge";
import {
  computeDailyFeatures,
  fillRelativeFeatures,
  yahooChartToBars,
  type DailyFeatureRow,
} from "@/lib/daily-features";
import { Readable } from "stream";

/**
 * GET /api/cron/daily-features — パターン工場 Layer 1: 当日の特徴量を BQ に追記
 *
 * 毎晩 (JST 17:00 目標) 全 JP 銘柄の当日分を計算し、
 * cavka.daily_features の当日パーティションに WRITE_TRUNCATE ロード (冪等)。
 * 過去分はローカルの scripts/daily-features-backfill.mts で投入済み。
 *
 * ?date=YYYY-MM-DD 指定で過去日の再計算 (休日はスキップ)。?dry=1 は保存なし。
 */

const CRON_SECRET = process.env.CRON_SECRET;
const BQ_PROJECT = "booking-data-388605";
const BQ_DATASET = "cavka";
const TABLE = "daily_features";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

function getBq(): BigQuery {
  const raw = process.env.BQ_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("BQ_SERVICE_ACCOUNT_JSON is not set");
  return new BigQuery({ projectId: BQ_PROJECT, credentials: JSON.parse(raw) });
}

function jstToday(): string {
  const jst = new Date(Date.now() + 9 * 3600 * 1000);
  return `${jst.getUTCFullYear()}-${String(jst.getUTCMonth() + 1).padStart(2, "0")}-${String(jst.getUTCDate()).padStart(2, "0")}`;
}

/** 🪓 当日の分割・併合 (Yahoo events.splits)。ticker → 新株数/旧株数 */
const splitsToday = new Map<string, number>();

async function fetchBars(symbol: string, targetDate?: string) {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=6mo&interval=1d&events=splits`;
    const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, cache: "no-store" });
    if (!res.ok) return [];
    const json = await res.json();
    if (targetDate) {
      const ev = (json?.chart?.result?.[0]?.events?.splits ?? {}) as Record<string, { date: number; numerator: number; denominator: number }>;
      for (const s of Object.values(ev)) {
        const d = new Date(s.date * 1000 + 9 * 3600 * 1000);
        const ds = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
        if (ds === targetDate && s.numerator && s.denominator) splitsToday.set(symbol.replace(/\.T$/, ""), s.numerator / s.denominator);
      }
    }
    return yahooChartToBars(json);
  } catch {
    return [];
  }
}

/**
 * 🪓 分割日の過去行を分割後ベースに揃える (2026-09-29 キオクシア 3:1 で判明)。
 * daily_features の close は投入時点の生値で、Yahoo のように遡って調整されない。
 * 放置すると、隣接行の close から OHLC を復元するパターン判定 (pattern_daily) に −67% の偽の崖が残る。
 * 二重適用の防止: BQ の前日 close ÷ Yahoo の (調整済み) 前日 close が倍率と一致するときだけ直す。
 */
async function repairSplitHistory(bq: BigQuery, targetDate: string, barsByTicker: Map<string, { date: string; close: number }[]>) {
  const repaired: { ticker: string; ratio: number; rows: number }[] = [];
  for (const [ticker, ratio] of splitsToday) {
    const bars = barsByTicker.get(ticker);
    const idx = bars?.findIndex((b) => b.date === targetDate) ?? -1;
    if (!bars || idx < 1) continue;
    const prevBar = bars[idx - 1];
    try {
      const [rows] = await bq.query({
        location: "asia-northeast1",
        query: `SELECT close FROM \`${BQ_PROJECT}.${BQ_DATASET}.${TABLE}\` WHERE ticker = @t AND date = @d LIMIT 1`,
        params: { t: ticker, d: prevBar.date },
      });
      const stored = Number((rows[0] as { close?: number } | undefined)?.close ?? 0);
      if (!stored || !prevBar.close) continue;
      const observed = stored / prevBar.close;
      if (Math.abs(observed / ratio - 1) > 0.1) continue; // 既に調整済み (or 別要因) → 触らない
      const [job] = await bq.createQueryJob({
        location: "asia-northeast1",
        query: `UPDATE \`${BQ_PROJECT}.${BQ_DATASET}.${TABLE}\` SET close = ROUND(close / @r, 2) WHERE ticker = @t AND date < @d`,
        params: { r: ratio, t: ticker, d: targetDate },
      });
      await job.getQueryResults();
      const n = Number(job.metadata?.statistics?.query?.numDmlAffectedRows ?? 0);
      repaired.push({ ticker, ratio, rows: n });
    } catch (e) {
      console.error(`[daily-features] 分割の過去行修正に失敗 ${ticker}:`, e);
    }
  }
  return repaired;
}

export async function GET(req: NextRequest) {
  const dry = req.nextUrl.searchParams.get("dry") === "1";
  const authHeader = req.headers.get("authorization");
  if (!dry && CRON_SECRET && authHeader !== `Bearer ${CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const targetDate = req.nextUrl.searchParams.get("date") ?? jstToday();
  const startedAt = Date.now();

  // ── ユニバース: 全上場銘柄 (ETF/ETN/投信除外)。急騰ハンターは小型株の世界が主戦場 ──
  const EXCLUDE_NAME = /投信|ＥＴＦ|ETF|上場|インデックス|指数|レバレッジ|インバース|ブル|ベア|ダブル|ｉＦ|ＮＦ|iシェア|MAXIS|純金|プラチナ|銀|原油|ガス|穀物|外債|米国債|リート|ETN/i;
  const universe = new Map<string, string>();
  try {
    for (const s of await getCachedJpStocks()) {
      if (/^\d{3,4}[0-9A-Z]?$/.test(s.ticker) && !EXCLUDE_NAME.test(s.name)) universe.set(s.ticker, s.name);
    }
  } catch {}
  // マスタ取得失敗時のフォールバック (最低限コア銘柄は更新する)
  for (const s of NIKKEI225) universe.set(s.ticker, s.name);
  for (const s of STOCK_LIST) if (s.market === "JP") universe.set(s.ticker, s.name);
  const tickers = Array.from(universe.keys());

  // ── 業種マップ (セクター相対の分母) ──
  const industryOf = new Map<string, string>();
  try {
    const snap = await getAdminDb().collection("meta").doc("industry_map").get();
    const map = (snap.data()?.map ?? {}) as Record<string, string>;
    for (const [t, ind] of Object.entries(map)) industryOf.set(t, ind);
  } catch (e) {
    console.error("[daily-features] industry_map 取得失敗 — セクター相対は空になります:", e);
  }

  // ── 日経平均 (地合い) ──
  const nikkeiBars = await fetchBars("^N225");
  const nikkeiByDate = new Map<string, number>();
  for (let i = 1; i < nikkeiBars.length; i++) {
    const prev = nikkeiBars[i - 1].close;
    if (prev > 0) nikkeiByDate.set(nikkeiBars[i].date, ((nikkeiBars[i].close - prev) / prev) * 100);
  }
  // 対象日に日経のバーが無い = 休場日 → スキップ
  if (!nikkeiByDate.has(targetDate)) {
    return NextResponse.json({ ok: true, date: targetDate, skipped: "休場日 (日経バーなし)" });
  }

  // ── 全銘柄: 当日行のみ計算 ──
  const rows: DailyFeatureRow[] = [];
  let fetched = 0;
  const CONCURRENCY = 14;
  splitsToday.clear();
  const barsByTicker = new Map<string, { date: string; close: number }[]>(); // 分割修正用 (分割銘柄だけ保持)
  for (let i = 0; i < tickers.length; i += CONCURRENCY) {
    const batch = tickers.slice(i, i + CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (t) => {
        const bars = await fetchBars(`${t}.T`, targetDate);
        fetched++;
        if (bars.length === 0) return [];
        if (splitsToday.has(t)) barsByTicker.set(t, bars.map((b) => ({ date: b.date, close: b.close })));
        // 対象日のバーが末尾に来るよう切り詰め (再計算対応)
        const idx = bars.findIndex((b) => b.date === targetDate);
        if (idx === -1) return [];
        const sector = industryOf.get(t) ?? null;
        return computeDailyFeatures(t, sector, bars.slice(0, idx + 1), { onlyLastDay: true });
      }),
    );
    for (const r of results) rows.push(...r);
  }

  fillRelativeFeatures(rows, nikkeiByDate);
  const dayRows = rows.filter((r) => r.date === targetDate);

  if (dayRows.length === 0) {
    return NextResponse.json({ ok: true, date: targetDate, skipped: "対象日の行ゼロ", fetched });
  }

  let splitRepairs: { ticker: string; ratio: number; rows: number }[] = [];
  if (!dry) {
    // 当日パーティションへ WRITE_TRUNCATE (冪等)
    const bq = getBq();
    // 🪓 分割銘柄の過去行を分割後ベースへ (当日行の投入前に。当日行は Yahoo 調整済みなのでそのまま正しい)
    if (splitsToday.size > 0) splitRepairs = await repairSplitHistory(bq, targetDate, barsByTicker);
    const partition = targetDate.replace(/-/g, "");
    const ndjson = dayRows.map((r) => JSON.stringify(r)).join("\n");
    await new Promise<void>((resolve, reject) => {
      const writeStream = bq
        .dataset(BQ_DATASET)
        .table(`${TABLE}$${partition}`)
        .createWriteStream({
          sourceFormat: "NEWLINE_DELIMITED_JSON",
          writeDisposition: "WRITE_TRUNCATE",
        });
      writeStream.on("job", () => {});
      writeStream.on("complete", () => resolve());
      writeStream.on("error", (e: Error) => reject(e));
      Readable.from([ndjson]).pipe(writeStream);
    });

    // 全銘柄の最新地形スコアを Firestore に保存 (スクリーナー/ランキング/候補が安価に読む用)
    // 4,000銘柄でも {ticker: score} は ~60KB で 1MB 制限内。score>=25 のみ保存 (安定はバッジ不要)
    try {
      const scores: Record<string, number> = {};
      for (const r of dayRows) {
        if (r.terrainScore != null && r.terrainScore >= 25) scores[r.ticker] = r.terrainScore;
      }
      await getAdminDb().collection("meta").doc("terrain_latest").set({
        date: targetDate,
        scores,
        count: Object.keys(scores).length,
        updatedAt: new Date().toISOString(),
      });
    } catch (e) {
      console.error("[daily-features] terrain_latest save failed:", e);
    }

    // 🌊 レジーム測定器: 市場の何%が60日安値か (breadth washout) を毎晩記録
    // 「暴落の底は予測しない、洗い流しの深さを測る」(清原『わが投資術』の翻訳)
    try {
      const g = computeGaugeFromRows(dayRows);
      if (g) {
        const ref = getAdminDb().collection("meta").doc("regime_gauge");
        const prev = await ref.get();
        const history: RegimePoint[] = ((prev.data()?.history as RegimePoint[]) ?? [])
          .filter((p) => p.date !== targetDate);
        history.push({ date: targetDate, low60Pct: g.low60Pct });
        history.sort((a, b) => a.date.localeCompare(b.date));
        await ref.set({
          date: targetDate,
          ...g,
          history: history.slice(-130),
          updatedAt: new Date().toISOString(),
        });
      }
    } catch (e) {
      console.error("[daily-features] regime_gauge save failed:", e);
    }
  }

  return NextResponse.json({
    ok: true,
    date: targetDate,
    rows: dayRows.length,
    fetched,
    dry,
    splits: Array.from(splitsToday, ([ticker, ratio]) => ({ ticker, ratio })),
    splitRepairs,
    elapsedMs: Date.now() - startedAt,
  });
}
