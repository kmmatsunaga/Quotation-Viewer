import { NextRequest, NextResponse } from "next/server";
import { getAdminDb } from "@/lib/firebase-admin";

/**
 * GET /api/rankings/score?date=YYYYMMDD (省略時は最新)
 *
 * Firestore meta/score_rankings_{YYYYMMDD} を返す。
 * 認証不要 (お気に入りや投資判断には個人情報含まれない)。
 */
export async function GET(req: NextRequest) {
  const date = req.nextUrl.searchParams.get("date");
  const db = getAdminDb();

  let docId: string;
  if (date && /^\d{8}$/.test(date)) {
    docId = `score_rankings_${date}`;
  } else {
    // latest pointer から
    const latest = await db.collection("meta").doc("score_rankings_latest").get();
    if (!latest.exists) {
      return NextResponse.json(
        { ok: false, error: "No rankings cached yet. Run /api/cron/score-rankings first." },
        { status: 404 }
      );
    }
    docId = (latest.data()?.ref as string) ?? "";
  }

  const snap = await db.collection("meta").doc(docId).get();
  if (!snap.exists) {
    return NextResponse.json({ ok: false, error: `Document ${docId} not found` }, { status: 404 });
  }
  const data = snap.data() ?? {};
  const computedAt =
    data.computedAt?.toDate?.()?.toISOString?.() ?? data.computedAtIso ?? null;

  // 🗻 超長期 (10年以上、週1更新の耐久性スコア) を銘柄ごとにマージする
  // 短中長は値動きの採点、超長期は財務体質の採点 — 別の cron が別の doc に書く
  let ultraUpdatedAt: string | null = null;
  const ultraByTicker = new Map<string, { ultra: number | null; grades: unknown; failedGates: string[]; notes: string[] }>();
  try {
    const u = await db.collection("meta").doc("ultra_long_rankings").get();
    if (u.exists) {
      ultraUpdatedAt = (u.data()?.updatedAt as string) ?? null;
      for (const e of (u.data()?.entries ?? []) as { ticker: string; ultra: number | null; grades: unknown; failedGates: string[]; notes: string[] }[]) {
        ultraByTicker.set(e.ticker, { ultra: e.ultra, grades: e.grades, failedGates: e.failedGates ?? [], notes: e.notes ?? [] });
      }
    }
  } catch { /* 超長期が無くても短中長は返す */ }
  const entries = ((data.entries ?? []) as { ticker: string }[]).map((e) => {
    const u = ultraByTicker.get(e.ticker);
    return u ? { ...e, ultra: u.ultra, ultraGrades: u.grades, ultraFailed: u.failedGates, ultraNotes: u.notes } : { ...e, ultra: null };
  });

  return NextResponse.json({
    ok: true,
    date: data.date,
    universe: data.universe,
    processed: data.processed,
    errors: data.errors,
    elapsedMs: data.elapsedMs,
    entries,
    computedAt,
    ultraUpdatedAt,
  });
}
