import { NextRequest, NextResponse } from "next/server";
import { getCronOrigin } from "@/lib/cron-origin";

/**
 * GET /api/cron/stock-master — 🏷 銘柄マスタの週次更新
 *
 * なぜ必要か (2026-08-28):
 *   マスタ (meta/jpStockMaster) は「手動または週1cron」設計だったが cron が
 *   存在せず、3ヶ月放置されていた。その間に上場した銘柄 (581A ＧＯ 等) の
 *   名前が無く、ウォールーム等でコード表示になっていた。
 *   新規上場は毎月あるので、週1で立花APIから取り直す。
 *
 * 実行: 毎週日曜 JST 08:00 (市場が閉まっていて立花APIが空いている時間)
 */

const CRON_SECRET = process.env.CRON_SECRET;
export const maxDuration = 120;
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const dry = req.nextUrl.searchParams.get("dry") === "1";
  const authHeader = req.headers.get("authorization");
  if (!dry && CRON_SECRET && authHeader !== `Bearer ${CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (dry) return NextResponse.json({ ok: true, dry: true, note: "実行すると POST /api/stocks/master を呼ぶ" });

  try {
    const origin = getCronOrigin(req);
    const res = await fetch(`${origin}/api/stocks/master`, {
      method: "POST",
      headers: { "x-api-key": process.env.MCP_API_KEY ?? "" },
      signal: AbortSignal.timeout(110_000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) return NextResponse.json({ ok: false, status: res.status, body: j }, { status: 502 });
    return NextResponse.json({ ok: true, count: j.count ?? null });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
