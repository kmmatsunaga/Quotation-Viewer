import { NextRequest, NextResponse } from "next/server";
import {
  detectPattern,
  toWeeklyCandles,
  toMonthlyCandles,
  getPatternTransitions,
  evaluateTransitionProximity,
  extractFeatures,
  type Candle,
  type MAWindows,
  type DetectedPattern,
} from "@/lib/chart-patterns";
import { exitGuide } from "@/lib/pattern-exit";

/**
 * 時間軸4分割 (2026-09-11): 各軸のMA窓。
 *  short   ⚡短期   日足 MA5/10/20   (1週〜1ヶ月の波)
 *  daily   🌱中期   日足 MA5/25/75   (従来のグリッド)
 *  weekly  🏔長期   週足 MA13/26/52  (3ヶ月/半年/1年の波)
 *  monthly 🗻超長期 月足 MA12/36/60  (1年/3年/5年 — 会社の人生の章)
 * 旧実装の月足は2年分しか取得せず80本に届かないため【常に空】だった。
 * 10年分を1回で取得して全軸を賄う。
 */
const AXIS_WINDOWS: Record<string, MAWindows> = {
  short: { s: 5, m: 10, l: 20 },
  daily: { s: 5, m: 25, l: 75 },
  weekly: { s: 13, m: 26, l: 52 },
  monthly: { s: 12, m: 36, l: 60 },
};

const YF_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
};

/**
 * GET /api/stocks/patterns?tickers=7203,AAPL,4062
 *
 * 複数銘柄のチャートパターンを判定して返す。
 * 各銘柄・各時間軸について「どのマスか」を1件返す (v2: 2026-12-15)。
 *   confidence = 見本としての質 0-100、grade = A (見本になる) / B (形は合っている) / C (型崩れ)
 *   why / weak = 満たしている条件・崩れている条件、exit = 出口の目安 (買い候補の型のみ)
 * Yahoo Finance の日足10年を1回取り、週足・月足はそこから作る。
 */
export async function GET(req: NextRequest) {
  const tickersParam = req.nextUrl.searchParams.get("tickers") ?? "";
  const tickers = tickersParam
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  if (tickers.length === 0) {
    return NextResponse.json({ patterns: {} });
  }

  // Limit to 20 tickers per request
  const limitedTickers = tickers.slice(0, 20);

  try {
    const results = await Promise.allSettled(
      limitedTickers.map(async (ticker) => {
        const isJP = /^\d{3,4}[A-Z]?$/.test(ticker);
        const yfTicker = isJP ? `${ticker}.T` : ticker;

        // 10年分の日足を1回で取得 (超長期の月足MA60に5年超が必要)
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
          yfTicker
        )}?range=10y&interval=1d&includePrePost=false`;

        const res = await fetch(url, {
          headers: YF_HEADERS,
          next: { revalidate: 300 }, // cache for 5 minutes
        });

        if (!res.ok) return { ticker, patterns: null };

        const json = await res.json();
        const result = json.chart?.result?.[0];
        if (!result) return { ticker, patterns: null };

        const timestamps: number[] = result.timestamp ?? [];
        const quote = result.indicators?.quote?.[0] ?? {};
        const meta = result.meta;

        // Build candle array
        const dailyCandles: Candle[] = [];
        for (let i = 0; i < timestamps.length; i++) {
          const o = quote.open?.[i];
          const h = quote.high?.[i];
          const l = quote.low?.[i];
          const c = quote.close?.[i];
          const v = quote.volume?.[i];
          if (o == null || h == null || l == null || c == null) continue;
          dailyCandles.push({
            time: new Date(timestamps[i] * 1000).toISOString().slice(0, 10),
            open: Math.round(o * 100) / 100,
            high: Math.round(h * 100) / 100,
            low: Math.round(l * 100) / 100,
            close: Math.round(c * 100) / 100,
            volume: v ?? 0,
          });
        }

        // Deduplicate by time
        const seen = new Map<string, Candle>();
        for (const c of dailyCandles) {
          seen.set(c.time as string, c);
        }
        const uniqueDaily = Array.from(seen.values());

        // Detect patterns per timeframe (時間軸4分割)
        const weeklyCandles = toWeeklyCandles(uniqueDaily);
        const monthlyCandles = toMonthlyCandles(uniqueDaily);

        const short = detectPattern(uniqueDaily, "short", 3, undefined, AXIS_WINDOWS.short);
        const daily = detectPattern(uniqueDaily, "daily", 3, undefined, AXIS_WINDOWS.daily);
        const weekly = detectPattern(weeklyCandles, "weekly", 3, undefined, AXIS_WINDOWS.weekly);
        const monthly = detectPattern(monthlyCandles, "monthly", 3, undefined, AXIS_WINDOWS.monthly);

        // Compute transitions for the top daily pattern
        let transitions = null;
        if (daily.length > 0) {
          const topId = daily[0].pattern.id;
          const dailyFeatures = extractFeatures(uniqueDaily);
          const rawTransitions = getPatternTransitions(topId);
          if (dailyFeatures && rawTransitions.length > 0) {
            transitions = rawTransitions.map((t) => ({
              ...t,
              proximity: evaluateTransitionProximity(dailyFeatures, t),
            }));
          }
        }

        return {
          ticker,
          name: meta?.shortName ?? meta?.longName ?? ticker,
          patterns: {
            short: short.map(simplify),
            daily: daily.map(simplify),
            weekly: weekly.map(simplify),
            monthly: monthly.map(simplify),
          },
          transitions,
        };
      })
    );

    const patterns: Record<string, unknown> = {};
    for (const r of results) {
      if (r.status === "fulfilled" && r.value) {
        patterns[r.value.ticker] = {
          name: r.value.name,
          patterns: r.value.patterns,
          transitions: r.value.transitions,
        };
      }
    }

    return NextResponse.json({ patterns });
  } catch (err) {
    console.error("Pattern detection error:", err);
    return NextResponse.json(
      { patterns: {}, error: "Failed to detect patterns" },
      { status: 500 }
    );
  }
}

/**
 * Simplify DetectedPattern for JSON response (remove heavy features).
 */
function simplify(d: DetectedPattern) {
  return {
    id: d.pattern.id,
    label: d.pattern.label,
    labelEn: d.pattern.labelEn,
    description: d.pattern.description,
    signal: d.pattern.signal,
    strength: d.pattern.strength,
    direction: d.pattern.direction,
    phase: d.pattern.phase,
    confidence: d.confidence,
    grade: d.grade,
    why: d.checks.filter((c) => c.ok === "yes").map((c) => c.label),
    weak: d.checks.filter((c) => c.ok === "no" || (c.must && c.ok === "partly")).map((c) => c.label),
    exit: exitGuide(d.pattern.id, d.features, d.timeframe),
    timeframe: d.timeframe,
    summary: {
      maOrder: d.features.maOrder,
      maSlopes: d.features.maSlopes,
      roc5: d.features.roc5,
      roc20: d.features.roc20,
      close: d.features.close,
    },
  };
}
