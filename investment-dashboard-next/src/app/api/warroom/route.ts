import { NextRequest, NextResponse } from "next/server";
import { tachibanaLogin, tachibanaLogout, getMarketQuotes } from "@/lib/tachibana";
import { getAdminAuth } from "@/lib/firebase-admin";
import { assess, fetchAvgVolume } from "@/lib/warroom-assess";
import { adjustQuotesForSplits } from "@/lib/corporate-actions";
import type { TachibanaMarketQuote } from "@/lib/tachibana";

const ALLOWED_EMAILS = ["make.some.noise6984@gmail.com"];

/**
 * 立花につながらない時の予備: Yahoo の株価から同じ形の時価を作る (板・成行は無し)。
 * 2026-10-23: PHP脆弱性への緊急対策とみられる立花側の遮断で、クラウド (Vercel) からの接続が
 * 9:20 以降すべてタイムアウトになった (日本の家庭回線からは接続可、Vercel の東京リージョンでも不可)。
 * ウォールームのカードとチャートが全部消えるより、板なしでも値動きが見える方がよい。
 */
async function yahooQuote(ticker: string): Promise<TachibanaMarketQuote | null> {
  try {
    const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${ticker}.T?range=1d&interval=5m`, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" }, cache: "no-store",
    });
    if (!res.ok) return null;
    const r = (await res.json())?.chart?.result?.[0];
    const m = r?.meta; const q = r?.indicators?.quote?.[0];
    if (!m || !q) return null;
    const price = Number(m.regularMarketPrice), prev = Number(m.chartPreviousClose ?? m.previousClose);
    if (!isFinite(price)) return null;
    const opens = (q.open ?? []) as (number | null)[], highs = (q.high ?? []) as (number | null)[];
    const lows = (q.low ?? []) as (number | null)[], closes = (q.close ?? []) as (number | null)[], vols = (q.volume ?? []) as (number | null)[];
    let pv = 0, vv = 0;
    for (let i = 0; i < closes.length; i++) {
      const h = highs[i], l = lows[i], c = closes[i], v = vols[i];
      if (h != null && l != null && c != null && v) { pv += ((h + l + c) / 3) * v; vv += v; }
    }
    const firstOpen = opens.find((x) => x != null) ?? null;
    const hi = Number(m.regularMarketDayHigh) || Math.max(...highs.filter((x): x is number => x != null));
    const lo = Number(m.regularMarketDayLow) || Math.min(...lows.filter((x): x is number => x != null));
    const volume = Number(m.regularMarketVolume) || vv || null;
    const vwap = vv > 0 ? pv / vv : null;
    const t = new Date((Number(m.regularMarketTime) + 9 * 3600) * 1000);
    const empty = Array.from({ length: 10 }, () => ({ price: null, quantity: null }));
    return {
      ticker, currentPrice: price,
      priceTime: `${String(t.getUTCHours()).padStart(2, "0")}:${String(t.getUTCMinutes()).padStart(2, "0")}`,
      prevClose: isFinite(prev) ? prev : null,
      changeAbs: isFinite(prev) ? Math.round((price - prev) * 100) / 100 : null,
      changePct: isFinite(prev) && prev > 0 ? Math.round((price / prev - 1) * 10000) / 100 : null,
      openPrice: firstOpen, highPrice: isFinite(hi) ? hi : null, lowPrice: isFinite(lo) ? lo : null,
      vwap, volume, turnover: vwap && volume ? Math.round(vwap * volume) : null, marketStatus: null,
      bids: empty, asks: empty, marketBidQty: null, marketAskQty: null, overQty: null, underQty: null,
    };
  } catch {
    return null;
  }
}

/** 立花の接続失敗を5分覚えておき、その間は毎回10秒のタイムアウトを待たずに予備へ回す (同一インスタンス内) */
let tachibanaDownUntil = 0;

/**
 * GET /api/warroom?tickers=7203,6501
 *
 * 場中ウォールーム用バッチ取得。立花 PRICE I/F の時価+板から、
 * デイトレ向けの派生指標と「場中評決」を計算して返す。
 * 評決ロジック本体は src/lib/warroom-assess.ts (snapshot cron と共用)。
 *
 * 認証: x-api-key (MCP) または Bearer (ブラウザ)。日本株のみ (板は立花)。
 */

export const maxDuration = 30;

export async function GET(req: NextRequest) {
  const apiKey = req.headers.get("x-api-key");
  const authHeader = req.headers.get("authorization");
  let authorized = false;
  if (apiKey && apiKey === process.env.MCP_API_KEY) authorized = true;
  else if (authHeader?.startsWith("Bearer ")) {
    try {
      const decoded = await getAdminAuth().verifyIdToken(authHeader.slice(7));
      if (decoded.email && ALLOWED_EMAILS.includes(decoded.email)) authorized = true;
    } catch {}
  }
  if (!authorized) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const tickersParam = req.nextUrl.searchParams.get("tickers") ?? "";
  const tickers = tickersParam
    .split(",")
    .map((t) => t.trim())
    .filter((t) => /^\d{3,4}[A-Z]?$/.test(t))  // 日本株のみ (板は立花)
    .slice(0, 20);
  if (tickers.length === 0) {
    return NextResponse.json({ ok: false, error: "有効な日本株 ticker がありません (板情報は日本株のみ)" }, { status: 400 });
  }

  const startedAt = Date.now();

  // 予備経路 (Yahoo): 板・成行は無いが、価格・前日比・VWAP・高安値・評決の一部は出せる
  const fallback = async (reason: string) => {
    const [quotes, avgVols] = await Promise.all([
      Promise.all(tickers.map((t) => yahooQuote(t))),
      Promise.all(tickers.map((t) => fetchAvgVolume(t))),
    ]);
    const avgVolMap = new Map(tickers.map((t, i) => [t, avgVols[i]]));
    const ok = quotes.filter((q): q is TachibanaMarketQuote => q !== null);
    const entries = ok.map((q) => assess(q, avgVolMap.get(q.ticker) ?? null, null));
    return NextResponse.json({
      ok: entries.length > 0,
      source: "yahoo",
      notice: "立花証券のAPIに接続できないため、Yahoo の株価で表示しています (板・成行の情報なし。数分遅れることがあります)",
      reason,
      entries,
      ...(entries.length === 0 ? { error: `立花・Yahooとも取得失敗 (${reason})` } : {}),
      computedAtIso: new Date().toISOString(),
      elapsedMs: Date.now() - startedAt,
    }, { status: entries.length > 0 ? 200 : 500 });
  };
  if (Date.now() < tachibanaDownUntil) return fallback("立花 接続不可 (直近の失敗を記憶中)");

  let session = null;
  try {
    session = await tachibanaLogin();
    const [quotes, avgVols] = await Promise.all([
      getMarketQuotes(session, tickers),
      Promise.all(tickers.map((t) => fetchAvgVolume(t))),
    ]);
    const avgVolMap = new Map(tickers.map((t, i) => [t, avgVols[i]]));
    // 🪓 分割日は立花の前日終値が分割前のまま → Yahoo で確かめて分割後ベースに直す (2026-09-29 キオクシア)
    const splits = await adjustQuotesForSplits(quotes);
    const entries = quotes.map((q) => assess(q, avgVolMap.get(q.ticker) ?? null, splits.get(q.ticker) ?? null));
    return NextResponse.json({
      ok: true,
      source: "tachibana",
      entries,
      computedAtIso: new Date().toISOString(),
      elapsedMs: Date.now() - startedAt,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const cause = (err as { cause?: { code?: string } })?.cause?.code ?? "";
    // 接続そのものができない (タイムアウト・DNS・接続拒否) ときだけ予備へ。立花の業務エラーはそのまま返す
    if (/fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|UND_ERR/i.test(`${msg} ${cause}`)) {
      tachibanaDownUntil = Date.now() + 5 * 60 * 1000;
      session = null;
      return fallback(`${msg}${cause ? ` (${cause})` : ""}`);
    }
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  } finally {
    if (session) await tachibanaLogout(session).catch(() => {});
  }
}
