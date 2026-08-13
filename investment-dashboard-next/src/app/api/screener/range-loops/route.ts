import { NextResponse } from "next/server";
import { getAdminDb } from "@/lib/firebase-admin";

/**
 * GET /api/screener/range-loops
 *
 * 📦 箱往復スクリーナーの最新結果を返す。
 * 計算は scripts/mine-range-loops.mts (週次) が Firestore meta/range_loops に書く。
 * ここは読むだけ — 画面表示のために毎回431万行を触らないための構成。
 */

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const snap = await getAdminDb().collection("meta").doc("range_loops").get();
    if (!snap.exists) {
      return NextResponse.json({ ok: true, empty: true, note: "まだ採掘されていません (scripts/mine-range-loops.mts --save)" });
    }
    return NextResponse.json({ ok: true, ...snap.data() });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
