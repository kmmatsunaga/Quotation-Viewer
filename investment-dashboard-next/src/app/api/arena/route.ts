import { NextRequest, NextResponse } from "next/server";
import { BigQuery } from "@google-cloud/bigquery";
import { getAdminAuth, getAdminDb } from "@/lib/firebase-admin";
import { getJpNameMap } from "@/lib/jp-stocks-cache";
import { DEFAULT_ROSTER, type ArenaGame, type ArenaOrder, type PlayerState } from "@/lib/arena";

const BQ_PROJECT = "booking-data-388605";

/** 保有銘柄の直近終値をまとめて引く (盤面のプラマイ表示用) */
async function fetchLatestCloses(tickers: string[]): Promise<Record<string, { close: number; date: string }>> {
  if (tickers.length === 0) return {};
  try {
    const raw = process.env.BQ_SERVICE_ACCOUNT_JSON;
    if (!raw) return {};
    const bq = new BigQuery({ projectId: BQ_PROJECT, credentials: JSON.parse(raw) });
    const [rows] = await bq.query({
      query: `
        SELECT ticker, close, FORMAT_DATE('%Y-%m-%d', date) AS d
        FROM (
          SELECT ticker, close, date,
                 ROW_NUMBER() OVER (PARTITION BY ticker ORDER BY date DESC) AS rn
          FROM \`${BQ_PROJECT}.cavka.daily_features\`
          WHERE ticker IN UNNEST(@t)
            AND date >= DATE_SUB(CURRENT_DATE('Asia/Tokyo'), INTERVAL 10 DAY)
        ) WHERE rn = 1`,
      params: { t: tickers },
    });
    return Object.fromEntries(
      (rows as { ticker: string; close: number; d: string }[]).map((r) => [r.ticker, { close: r.close, date: r.d }]),
    );
  } catch {
    return {};   // 価格が引けなくても盤面は出す (プラマイが「—」になるだけ)
  }
}

/**
 * ⚔ Arena API
 *
 * GET  /api/arena                     → 自分のゲーム一覧
 * GET  /api/arena?gameId=xxx          → ゲームの全状態 (盤面)
 * POST /api/arena {action:"create"}   → 新ラウンド作成 (複数ラウンド可)
 * POST /api/arena {action:"order"}    → 注文 (翌営業日の寄りで約定)
 *      人間: 自分のプレイヤーのみ / x-api-key: cavka プレイヤーも可 (Claude参戦用)
 */

export const dynamic = "force-dynamic";
const API_KEY = process.env.MCP_API_KEY;

async function resolveUid(req: NextRequest): Promise<{ uid: string | null; viaApiKey: boolean }> {
  const apiKey = req.headers.get("x-api-key");
  if (apiKey && API_KEY && apiKey === API_KEY) {
    const email = req.nextUrl.searchParams.get("email") ?? (await req.clone().json().catch(() => ({})))?.email;
    if (email) {
      try { return { uid: (await getAdminAuth().getUserByEmail(email)).uid, viaApiKey: true }; } catch { /* fall */ }
    }
    return { uid: null, viaApiKey: true };
  }
  const authHeader = req.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    try { return { uid: (await getAdminAuth().verifyIdToken(authHeader.slice(7))).uid, viaApiKey: false }; } catch { /* fall */ }
  }
  return { uid: null, viaApiKey: false };
}

export async function GET(req: NextRequest) {
  const { uid } = await resolveUid(req);
  if (!uid) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const db = getAdminDb();
  const gameId = req.nextUrl.searchParams.get("gameId");

  if (!gameId) {
    const snap = await db.collection("users").doc(uid).collection("arenaGames")
      .orderBy("createdAt", "desc").limit(20).get();
    return NextResponse.json({
      ok: true,
      games: snap.docs.map((d) => {
        const g = d.data() as ArenaGame;
        return { id: d.id, name: g.name, startDate: g.startDate, endDate: g.endDate, status: g.status, capital: g.capital, lastTickDate: g.lastTickDate ?? null };
      }),
    });
  }

  const gref = db.collection("users").doc(uid).collection("arenaGames").doc(gameId);
  const gdoc = await gref.get();
  if (!gdoc.exists) return NextResponse.json({ error: "not found" }, { status: 404 });
  const game = gdoc.data() as ArenaGame;

  const heldTickers = [...new Set(
    Object.values(game.players).flatMap((p) => Object.keys(p?.positions ?? {})),
  )];
  const [navSnap, tradesSnap, ordersSnap, prices] = await Promise.all([
    gref.collection("nav").orderBy("date").get(),
    gref.collection("trades").orderBy("date", "desc").limit(120).get(),
    gref.collection("orders").where("status", "==", "pending").get(),
    fetchLatestCloses(heldTickers),
  ]);

  return NextResponse.json({
    ok: true,
    game: { id: gameId, ...game },
    prices,   // ticker → { close, date }: 盤面の現在値・プラマイ表示用
    navHistory: navSnap.docs.map((d) => d.data()),
    trades: tradesSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
    pendingOrders: ordersSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
  });
}

export async function POST(req: NextRequest) {
  const { uid, viaApiKey } = await resolveUid(req);
  if (!uid) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = await req.json().catch(() => ({}));
  const db = getAdminDb();

  if (body.action === "create") {
    const capital = Math.max(100_000, Math.min(Number(body.capital ?? 3_000_000), 1_000_000_000));
    const start = typeof body.startDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.startDate)
      ? body.startDate
      : new Date(Date.now() + 9 * 3600 * 1000 + 86400000).toISOString().slice(0, 10);
    const months = Math.max(1, Math.min(Number(body.months ?? 3), 12));
    const end = new Date(new Date(start + "T00:00:00Z").getTime() + months * 30.5 * 86400000).toISOString().slice(0, 10);

    // 🏟 百人組手モード: 流派×パラメータで100体を生成し、あなたとCavkaも見届け役として参加
    const battle = body.mode === "battle100";
    const roster = battle
      ? [
          DEFAULT_ROSTER.find((p) => p.id === "you")!,
          ...(await import("@/lib/arena-battle100")).generateBattleRoster(),
          DEFAULT_ROSTER.find((p) => p.id === "cavka")!,
        ]
      : DEFAULT_ROSTER;

    const players: Record<string, PlayerState> = {};
    for (const p of roster) players[p.id] = { cash: capital, positions: {}, memo: {} };

    const game: ArenaGame = {
      name: String(body.name ?? (battle ? `🏟 百人組手 ${start}` : `ラウンド ${start}`)).slice(0, 40),
      startDate: start, endDate: end, capital,
      status: "active", ownerUid: uid,
      ...(battle ? { mode: "battle100" as const } : {}),
      roster, players,
      createdAt: new Date().toISOString(),
      seed: Math.floor(Math.random() * 2 ** 31),
      tickCount: 0,
    };
    const ref = await db.collection("users").doc(uid).collection("arenaGames").add(game as unknown as Record<string, unknown>);
    return NextResponse.json({ ok: true, gameId: ref.id, game: { id: ref.id, ...game } });
  }

  if (body.action === "order") {
    const { gameId, ticker, side, shares } = body;
    const playerId = viaApiKey ? String(body.playerId ?? "cavka") : "you";
    if (!gameId || !ticker || !["buy", "sell"].includes(side) || !(Number(shares) >= 1)) {
      return NextResponse.json({ error: "gameId, ticker, side(buy|sell), shares(>=1) required" }, { status: 400 });
    }
    const gref = db.collection("users").doc(uid).collection("arenaGames").doc(String(gameId));
    const gdoc = await gref.get();
    if (!gdoc.exists) return NextResponse.json({ error: "game not found" }, { status: 404 });
    const game = gdoc.data() as ArenaGame;
    if (game.status !== "active") return NextResponse.json({ error: "ラウンドは終了しています" }, { status: 400 });

    const names = await getJpNameMap().catch(() => new Map<string, string>());
    const order: ArenaOrder = {
      playerId,
      ticker: String(ticker).toUpperCase(),
      name: names.get(String(ticker).toUpperCase()) ?? String(ticker),
      side, shares: Math.floor(Number(shares)),
      reasons: Array.isArray(body.reasons) ? body.reasons.slice(0, 5).map(String) : (body.reason ? [String(body.reason)] : []),
      placedAt: new Date().toISOString(),
      status: "pending",
    };
    const oref = await gref.collection("orders").add(order);
    return NextResponse.json({
      ok: true, orderId: oref.id, order,
      note: "翌営業日の寄り値で約定します (夜のうちはキャンセル可)",
    });
  }

  if (body.action === "cancelOrder") {
    const { gameId, orderId } = body;
    if (!gameId || !orderId) return NextResponse.json({ error: "gameId, orderId required" }, { status: 400 });
    const oref = db.collection("users").doc(uid).collection("arenaGames").doc(String(gameId)).collection("orders").doc(String(orderId));
    const od = await oref.get();
    if (!od.exists || (od.data() as ArenaOrder).status !== "pending") {
      return NextResponse.json({ error: "取り消せる状態ではありません" }, { status: 400 });
    }
    await oref.set({ status: "rejected", rejectReason: "ユーザーが取り消し" }, { merge: true });
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: "unknown action" }, { status: 400 });
}
