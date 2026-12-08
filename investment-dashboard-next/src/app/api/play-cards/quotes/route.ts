import { NextRequest, NextResponse } from "next/server";
import { fetchCardQuote } from "@/lib/play-card-quote";

/**
 * GET /api/play-cards/quotes?tickers=7867,6645
 * 作戦カードの 1 行表示に使う相場断面 (現在値・当日高安・25 日線からの距離)。公開の市場データのみ。
 */
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const tickers = (req.nextUrl.searchParams.get("tickers") ?? "")
    .split(",").map((t) => t.trim()).filter((t) => /^[0-9A-Z.\-]{1,10}$/.test(t)).slice(0, 40);
  const quotes = await Promise.all(tickers.map((t) => fetchCardQuote(t)));
  return NextResponse.json({
    ok: true,
    quotes: Object.fromEntries(tickers.map((t, i) => [t, quotes[i]]).filter(([, q]) => q)),
  });
}
