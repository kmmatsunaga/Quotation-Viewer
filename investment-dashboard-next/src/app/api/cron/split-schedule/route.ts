import { NextRequest, NextResponse } from "next/server";
import { getAdminDb } from "@/lib/firebase-admin";
import { buildSchedulesForDay, type SplitSchedule } from "@/lib/split-schedule";

/**
 * GET /api/cron/split-schedule[?date=YYYYMMDD | ?days=N]
 *
 * 🪓 TDnet の当日開示から 株式分割・併合 の告知を拾い、PDF から基準日・比率を読んで
 * meta/split_schedule に積む (平日 JST 17:40)。イベント地図 (/api/events/horizon) が読む。
 * ?days=N で過去 N 日をまとめて走査 (初回の埋め戻し用。TDnet は約1ヶ月分保持)。
 *
 * 認証: Bearer CRON_SECRET または x-api-key MCP_API_KEY (手動実行)
 */
export const maxDuration = 300;
export const dynamic = "force-dynamic";

function jstYmd(offsetDays = 0): string {
  const j = new Date(Date.now() + 9 * 3600 * 1000 - offsetDays * 86400000);
  return `${j.getUTCFullYear()}${String(j.getUTCMonth() + 1).padStart(2, "0")}${String(j.getUTCDate()).padStart(2, "0")}`;
}

export async function GET(req: NextRequest) {
  const auth = req.headers.get("authorization");
  const apiKey = req.headers.get("x-api-key");
  const ok =
    (process.env.CRON_SECRET && auth === `Bearer ${process.env.CRON_SECRET}`) ||
    (process.env.MCP_API_KEY && apiKey === process.env.MCP_API_KEY);
  if (!ok) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const startedAt = Date.now();
  const dateParam = req.nextUrl.searchParams.get("date");
  const days = Math.min(Number(req.nextUrl.searchParams.get("days") ?? 1) || 1, 35);
  const targets = dateParam && /^\d{8}$/.test(dateParam) ? [dateParam] : Array.from({ length: days }, (_, i) => jstYmd(i));

  try {
    const db = getAdminDb();
    const ref = db.collection("meta").doc("split_schedule");
    const snap = await ref.get();
    const items = ((snap.data()?.items ?? {}) as Record<string, SplitSchedule>);

    const found: SplitSchedule[] = [];
    for (const ymd of targets) {
      // 土日は開示なし
      const d = new Date(`${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}T00:00:00Z`).getUTCDay();
      if (d === 0 || d === 6) continue;
      const list = await buildSchedulesForDay(ymd);
      for (const s of list) {
        // 同じ銘柄の告知は最新の開示で上書き (日程変更のお知らせに対応)
        const key = s.ticker;
        const prev = items[key];
        if (!prev || prev.announcedAt <= s.announcedAt) items[key] = s;
        found.push(s);
      }
    }

    // 落ち日から 60 日経ったものは掃除
    const cutoff = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
    for (const [k, v] of Object.entries(items)) {
      const d = v.exDate ?? v.announcedAt;
      if (d < cutoff) delete items[k];
    }

    await ref.set({ items, count: Object.keys(items).length, updatedAt: new Date().toISOString() });

    return NextResponse.json({
      ok: true, scannedDays: targets.length, found: found.length, total: Object.keys(items).length,
      unparsed: found.filter((s) => !s.parsedOk).map((s) => ({ ticker: s.ticker, name: s.name, title: s.title, pdf: s.pdf })),
      items: found.map((s) => ({ ticker: s.ticker, name: s.name, label: s.label, recordDate: s.recordDate, exDate: s.exDate, parsedOk: s.parsedOk })),
      elapsedMs: Date.now() - startedAt,
    });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
