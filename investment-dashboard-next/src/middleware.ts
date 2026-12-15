import { NextResponse } from "next/server";

/**
 * 定時処理 (/api/cron/*) は Cloud Run だけで動かす (2026-12-15)。
 *
 * 経緯: 2026-11-13 に Vercel が上限超過で止まり、本番と定時処理を Cloud Run に移した。
 * 12/13 に Vercel が復帰すると、vercel.json の crons が Vercel 側でも動き出し、
 * Cloud Scheduler → /api/cron/dispatch と二重に走る (LINE 通知が2通、BQ に同じ日の行が2回)。
 * vercel.json の crons は dispatch が読む「定義の1か所」なので消せない。
 * そこで Vercel 上では入口で止める。どうしても Vercel で動かす時は CRON_ON_VERCEL=1。
 */
export function middleware() {
  if (process.env.VERCEL === "1" && process.env.CRON_ON_VERCEL !== "1") {
    return NextResponse.json({ ok: true, skipped: "定時処理は Cloud Run が担当 (Vercel では動かしません)" });
  }
  return NextResponse.next();
}

export const config = { matcher: "/api/cron/:path*" };
