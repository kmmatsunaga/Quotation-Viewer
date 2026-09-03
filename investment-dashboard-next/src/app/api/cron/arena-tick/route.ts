import { NextRequest, NextResponse } from "next/server";
import { BigQuery } from "@google-cloud/bigquery";
import { getAdminDb } from "@/lib/firebase-admin";
import {
  BOT_BRAINS, executeOrders, intentsToOrders, navOf,
  type ArenaGame, type ArenaOrder, type BotContext, type DayPrice,
} from "@/lib/arena";
import { kiyoharaGate, buildKiyoharaList, type ScreenerEntry } from "@/lib/net-cash";

/**
 * GET /api/cron/arena-tick — ⚔ Arena の1営業日を進める
 *
 * 毎晩 (JST 21:15、daily-features 17:00 の後) に:
 *   1. 保留中の注文を【今日の寄り値】で約定する
 *      (注文は前日の引け後に出されたもの = 誠実な約定モデル)
 *   2. ボットが今日のデータで考え、明日の寄りで約定する注文を出す
 *   3. 全員を今日の引け値で時価評価し、資産曲線に1点追記する
 *   4. 終了日を過ぎたラウンドは清算・確定する
 *
 * 休場日は daily_features に行が無いので自然にスキップされる。
 */

const CRON_SECRET = process.env.CRON_SECRET;
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;
export const maxDuration = 300;
export const dynamic = "force-dynamic";

function getBq(): BigQuery {
  const raw = process.env.BQ_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("BQ_SERVICE_ACCOUNT_JSON is not set");
  return new BigQuery({ projectId: BQ_PROJECT, credentials: JSON.parse(raw) });
}

interface Pick { ticker: string; name: string; reasons: string[] }

export async function GET(req: NextRequest) {
  const dry = req.nextUrl.searchParams.get("dry") === "1";
  const authHeader = req.headers.get("authorization");
  if (!dry && CRON_SECRET && authHeader !== `Bearer ${CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const db = getAdminDb();
  const bq = getBq();
  const results: Record<string, unknown>[] = [];

  try {
    // ── 最新の営業日と価格 (daily_features の最新日 = 今日 or 直近営業日) ──
    const [[dRow]] = await bq.query(`
      SELECT FORMAT_DATE('%Y-%m-%d', MAX(date)) AS d FROM \`${P}.daily_features\``);
    const today = (dRow as { d: string }).d;

    const [pxRows] = await bq.query(`
      SELECT ticker, close, openToClosePct, turnover
      FROM \`${P}.daily_features\`
      WHERE date = DATE('${today}') AND close IS NOT NULL AND close > 0`);
    const prices = new Map<string, DayPrice>();
    const closes = new Map<string, number>();
    const liquid: { ticker: string; name: string }[] = [];
    for (const r of pxRows as { ticker: string; close: number; openToClosePct: number | null; turnover: number | null }[]) {
      const open = r.openToClosePct != null ? r.close / (1 + r.openToClosePct / 100) : r.close;
      prices.set(r.ticker, { open: Math.round(open * 10) / 10, close: r.close });
      closes.set(r.ticker, r.close);
      if ((r.turnover ?? 0) >= 2e8 && r.close >= 100) liquid.push({ ticker: r.ticker, name: r.ticker });
    }

    // ── アクティブなゲームを収集 ──
    // collectionGroup + where はコレクショングループ用インデックスが必要で、
    // 未作成だと500になる (2026-08-25 に実測)。対象ユーザーは CAVKA_CRON_EMAILS で
    // 確定しているので、ユーザーごとの通常クエリで拾う (インデックス不要)。
    const { resolveUidByEmail } = await import("@/lib/firebase-admin");
    const emails = (process.env.CAVKA_CRON_EMAILS ?? "make.some.noise6984@gmail.com").split(",").map((e) => e.trim()).filter(Boolean);
    const gameDocs: FirebaseFirestore.QueryDocumentSnapshot[] = [];
    for (const email of emails) {
      const uid = await resolveUidByEmail(email);
      if (!uid) continue;
      const snap = await db.collection("users").doc(uid).collection("arenaGames").where("status", "==", "active").get();
      gameDocs.push(...snap.docs);
    }
    if (gameDocs.length === 0) return NextResponse.json({ ok: true, today, games: 0, note: "アクティブなラウンドなし" });

    for (const gameDoc of gameDocs) {
      const game = gameDoc.data() as ArenaGame;
      const gref = gameDoc.ref;
      const uid = gref.parent.parent?.id ?? game.ownerUid;

      if (today < game.startDate) { results.push({ game: game.name, note: "開始前" }); continue; }
      if (game.lastTickDate === today) { results.push({ game: game.name, note: "本日処理済み (冪等)" }); continue; }

      // ── 候補データ (ボットの目) — ゲームのオーナーの保存済みおすすめを使う ──
      const recSnap = await db.collection("users").doc(uid).collection("dailyRecommendations")
        .orderBy("generatedAt", "desc").limit(1).get();
      const horizons = (recSnap.docs[0]?.data()?.horizons ?? {}) as Record<string, Pick[]>;
      const shortPicks = horizons.short ?? [];
      const midPicks = horizons.mid ?? [];

      let kiyoharaPicks: Pick[] = [];
      try {
        const ncDoc = await db.collection("meta").doc("net_cash_screener").get();
        const entries = (ncDoc.data()?.entries ?? []) as ScreenerEntry[];
        kiyoharaPicks = buildKiyoharaList(kiyoharaGate(entries, new Set()), 8)
          .map((p) => ({ ticker: p.ticker, name: p.name, reasons: p.reasons }));
      } catch { /* スクリーナー未更新でも他キャラは動ける */ }

      // 銘柄名の解決 (liquid の name はティッカーのままなので、候補側の名前で補完)
      const nameFix = new Map<string, string>();
      for (const p of [...shortPicks, ...midPicks, ...kiyoharaPicks]) nameFix.set(p.ticker, p.name);

      // ── 1. 保留注文の約定 (今日の寄り値) ──
      const ordersSnap = await gref.collection("orders").where("status", "==", "pending").get();
      // 公平性の要: 今日の寄り (JST 9:00 = UTC 0:00) より前に出された注文だけを
      // 今日の寄り値で約定させる。9時以降の注文は「相場を見てから過去の値段で
      // 買う」ズルになるため、次の営業日の寄りまで待たせる。
      const cutoff = `${today}T00:00:00.000Z`;
      const byPlayer = new Map<string, { ref: FirebaseFirestore.DocumentReference; o: ArenaOrder }[]>();
      for (const od of ordersSnap.docs) {
        const o = od.data() as ArenaOrder;
        if (o.placedAt >= cutoff) continue;   // 寄り後の注文 → 次のtickで約定
        if (!byPlayer.has(o.playerId)) byPlayer.set(o.playerId, []);
        byPlayer.get(o.playerId)!.push({ ref: od.ref, o });
      }
      let filled = 0, rejected = 0;
      for (const [playerId, list] of byPlayer) {
        const state = game.players[playerId];
        if (!state) continue;
        const executed = executeOrders(state, list.map((x) => x.o), prices, today);
        for (let i = 0; i < executed.length; i++) {
          const ex = executed[i];
          const src = list.find((x) => x.o.ticker === ex.ticker && x.o.side === ex.side && x.ref);
          if (src) await src.ref.set(ex, { merge: true });
          if (ex.status === "filled") {
            filled++;
            await gref.collection("trades").add({ ...ex, date: today });
          } else rejected++;
        }
      }

      // ── 2. ボットの思考 → 明日の注文 ──
      let botOrders = 0;
      for (const player of game.roster) {
        if (player.kind !== "bot") continue;
        const brain = BOT_BRAINS[player.id];
        const state = game.players[player.id];
        if (!brain || !state) continue;
        const ctx: BotContext = {
          game, state, nav: navOf(state, closes), today, tickCount: game.tickCount,
          closes, shortPicks, midPicks, kiyoharaPicks,
          liquidUniverse: liquid.map((l) => ({ ticker: l.ticker, name: nameFix.get(l.ticker) ?? l.ticker })),
        };
        const orders = intentsToOrders(brain(ctx), ctx, player.id);
        for (const o of orders) { await gref.collection("orders").add(o); botOrders++; }
      }

      // ── 3. 時価評価 → 資産曲線 ──
      const navs: Record<string, number> = {};
      for (const p of game.roster) {
        const st = game.players[p.id];
        if (st) navs[p.id] = navOf(st, closes);
      }
      await gref.collection("nav").doc(today).set({ date: today, navs, at: new Date().toISOString() });

      // ── 4. 終了判定 ──
      const finished = today >= game.endDate;
      // ⚠ set({merge:true}) は【深いマージ】で、メモリ上で delete したポジションが
      //   Firestore に残り続ける (ゴースト保有)。イナズマが15銘柄抱えた事故の原因
      //   (2026-09-01 発覚)。update() は指定パスの値を丸ごと置換するのでこちらを使う。
      await gref.update({
        players: game.players,
        tickCount: game.tickCount + 1,
        lastTickDate: today,
        ...(finished ? { status: "finished", finishedAt: new Date().toISOString(), finalNavs: navs } : {}),
      });

      results.push({ game: game.name, today, filled, rejected, botOrders, navs, finished });
    }

    return NextResponse.json({ ok: true, today, games: results.length, results });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
