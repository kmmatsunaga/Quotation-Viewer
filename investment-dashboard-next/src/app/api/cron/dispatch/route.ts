import { NextRequest, NextResponse } from "next/server";
import { getCronOrigin } from "@/lib/cron-origin";
import { dueCrons, type CronEntry } from "@/lib/cron-dispatch";
import vercelJson from "../../../../../vercel.json";

/**
 * GET /api/cron/dispatch — 定時実行の入口 (Cloud Run 用)
 *
 * 2026-11-13: Vercel Hobby の停止で Cloud Run へ移行。Vercel の cron は vercel.json の 36 本を
 * Vercel が叩いていたが、Cloud Scheduler は無料枠が 3 本なので、
 * 「5 分に 1 回この入口を叩く → vercel.json の schedule を見て、この 5 分窓に該当する cron を
 * まとめて実行する」形にする。cron の定義は vercel.json 1 か所のまま (二重管理しない)。
 *
 * - 窓: [now − 5分, now) の各分について schedule (UTC) が一致する path を集める
 * - 各 path を Authorization: Bearer CRON_SECRET で呼ぶ (Vercel が付けるのと同じヘッダ)
 * - 並列に呼び、全部の結果を待って返す (Cloud Scheduler の attempt deadline は 30 分まで。
 *   各 cron は maxDuration 300 秒以内なので余裕)
 * - 認証: Bearer CRON_SECRET または x-api-key MCP_API_KEY。?dry=1 で該当の列挙だけ
 * - ?at=YYYY-MM-DDTHH:MMZ で窓の終端を指定できる (欠測の埋め戻し用)
 */
// Vercel の無料プランは 300 秒が上限で、それを超える値があるとデプロイ自体が失敗する (2026-12-15)。
// Cloud Run はこの値を見ない (サービス側の timeout 1800 秒が効く) ので、300 にしても定時処理は変わらない。
export const maxDuration = 300;
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const auth = req.headers.get("authorization");
  const apiKey = req.headers.get("x-api-key");
  const ok =
    (process.env.CRON_SECRET && auth === `Bearer ${process.env.CRON_SECRET}`) ||
    (process.env.MCP_API_KEY && apiKey === process.env.MCP_API_KEY);
  if (!ok) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const dry = req.nextUrl.searchParams.get("dry") === "1";
  const atParam = req.nextUrl.searchParams.get("at");
  const end = atParam ? new Date(atParam) : new Date();
  if (isNaN(end.getTime())) return NextResponse.json({ ok: false, error: "at が日時として読めません" }, { status: 400 });
  const windowMin = Math.min(60, Math.max(1, Number(req.nextUrl.searchParams.get("window") ?? 5) || 5));

  const entries = (vercelJson as { crons?: CronEntry[] }).crons ?? [];
  const due = dueCrons(entries, end, windowMin);
  if (dry) return NextResponse.json({ ok: true, dry: true, end: end.toISOString(), windowMin, due: due.map((e) => e.path) });

  const origin = getCronOrigin(req);
  const startedAt = Date.now();
  const results = await Promise.allSettled(
    due.map(async (e) => {
      const t0 = Date.now();
      const res = await fetch(`${origin}${e.path}`, {
        headers: { Authorization: `Bearer ${process.env.CRON_SECRET ?? ""}` },
        cache: "no-store",
        signal: AbortSignal.timeout(20 * 60 * 1000),
      });
      const text = await res.text();
      return { path: e.path, status: res.status, ms: Date.now() - t0, body: text.slice(0, 200) };
    }),
  );
  const out = results.map((r, i) => r.status === "fulfilled" ? r.value : { path: due[i].path, status: 0, ms: 0, body: String((r as PromiseRejectedResult).reason).slice(0, 200) });
  const failed = out.filter((r) => r.status < 200 || r.status >= 300);
  console.log(`[dispatch] ${end.toISOString()} ran=${out.length} failed=${failed.length} ${failed.map((f) => `${f.path}:${f.status}`).join(",")}`);
  return NextResponse.json({ ok: failed.length === 0, end: end.toISOString(), windowMin, ran: out, elapsedMs: Date.now() - startedAt });
}
