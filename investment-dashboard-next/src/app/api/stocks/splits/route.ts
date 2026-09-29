import { NextRequest, NextResponse } from "next/server";
import { fetchSplits } from "@/lib/corporate-actions";

/**
 * GET /api/stocks/splits?tickers=285A,3099&days=400
 *
 * 🪓 直近の株式分割・併合 (Yahoo events.splits)。資産ページが保有への未反映を検出するのに使う。
 * ratio = 新株数/旧株数 (3:1 分割 = 3)。日付は落ち日 (JST)。
 */
export const maxDuration = 30;

export async function GET(req: NextRequest) {
  const tickers = (req.nextUrl.searchParams.get("tickers") ?? "")
    .split(",").map((t) => t.trim()).filter(Boolean).slice(0, 60);
  const days = Math.max(5, Math.min(730, Number(req.nextUrl.searchParams.get("days") ?? 400) || 400));
  if (tickers.length === 0) return NextResponse.json({ ok: true, splits: [] });
  try {
    const splits = await fetchSplits(tickers, days);
    const since = new Date(Date.now() - days * 86400 * 1000).toISOString().slice(0, 10);
    return NextResponse.json({ ok: true, splits: splits.filter((s) => s.date >= since) });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message, splits: [] }, { status: 500 });
  }
}
