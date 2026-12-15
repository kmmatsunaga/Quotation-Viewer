/**
 * 🗺 作戦カード用の相場断面 (サーバー側)。Yahoo 日足 3 か月から
 * 現在値・当日の高値/安値・25 日線を取る。画面 (/api/play-cards/quotes) と見張り cron の両方で使う。
 */
import { prevCloseFromChart } from "@/lib/yahoo-prev-close";
import type { CardQuote } from "@/lib/play-card";

const YF_HEADERS = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" };

export function yahooSymbol(ticker: string, market?: string): string {
  const isJP = market ? market === "JP" : /^\d{3,4}[A-Z]?$/.test(ticker);
  return isJP ? `${ticker}.T` : ticker;
}

export async function fetchCardQuote(ticker: string, market?: string): Promise<CardQuote | null> {
  try {
    // range=3mo: 25 日線に足りる長さ。chartPreviousClose は 3 か月前の終値なので使わない (yahoo-prev-close.ts)
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(ticker, market))}?range=3mo&interval=1d&includePrePost=false`;
    // 60 秒は同じ値を使い回す (画面の行き来・見張り cron とも分単位の鮮度で十分)
    const res = await fetch(url, { headers: YF_HEADERS, next: { revalidate: 60 }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const r = (await res.json())?.chart?.result?.[0];
    const meta = r?.meta;
    if (!meta) return null;
    const ts: number[] = r.timestamp ?? [];
    const q = r.indicators?.quote?.[0] ?? {};
    const closes: (number | null)[] = q.close ?? [];
    const highs: (number | null)[] = q.high ?? [];
    const lows: (number | null)[] = q.low ?? [];
    const off: number = meta.gmtoffset ?? 0;
    const dayKey = (t: number) => Math.floor((t + off) / 86400);

    const lastValid = [...closes].reverse().find((c): c is number => typeof c === "number" && c > 0) ?? 0;
    const price: number = meta.regularMarketPrice ?? lastValid;
    if (!(price > 0)) return null;
    const lastT: number | undefined = meta.regularMarketTime ?? ts[ts.length - 1];
    const todayKey = typeof lastT === "number" ? dayKey(lastT) : null;

    // 当日バーの高値・安値 (無ければ meta)。確定足 = 当日より前
    let dayHigh: number | null = meta.regularMarketDayHigh ?? null;
    let dayLow: number | null = meta.regularMarketDayLow ?? null;
    const hist: number[] = [];
    for (let i = 0; i < ts.length; i++) {
      const c = closes[i];
      if (todayKey != null && dayKey(ts[i]) >= todayKey) {
        if (typeof highs[i] === "number") dayHigh = Math.max(dayHigh ?? 0, highs[i] as number);
        if (typeof lows[i] === "number") dayLow = dayLow == null ? (lows[i] as number) : Math.min(dayLow, lows[i] as number);
        continue;
      }
      if (typeof c === "number" && c > 0) hist.push(c);
    }
    const sma25 = hist.length >= 25 ? hist.slice(-25).reduce((s, v) => s + v, 0) / 25 : null;

    return {
      ticker,
      price,
      prevClose: prevCloseFromChart(meta, ts, closes),
      dayHigh, dayLow,
      sma25: sma25 != null ? Math.round(sma25 * 100) / 100 : null,
      dist25Pct: sma25 ? Math.round(((price - sma25) / sma25) * 1000) / 10 : null,
      date: typeof lastT === "number" ? new Date((lastT + off) * 1000).toISOString().slice(0, 10) : null,
    };
  } catch {
    return null;
  }
}
