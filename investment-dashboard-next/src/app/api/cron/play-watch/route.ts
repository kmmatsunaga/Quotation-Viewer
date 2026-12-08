import { NextRequest, NextResponse } from "next/server";
import { getAdminDb, resolveUidByEmail, getUserLineCreds } from "@/lib/firebase-admin";
import { sendLineMessage } from "@/lib/line-notify";
import { fetchCardQuote } from "@/lib/play-card-quote";
import { evaluateCard, buildCardMessage, jstToday, summarizeCard, type PlayCard, type CardEvent, type CardQuote } from "@/lib/play-card";

/**
 * GET /api/cron/play-watch — 🗺 作戦カードの見張り番
 *
 * 平日の前場引け後と大引け後に走る。本人が先に決めた線 (利確・撤退・期限・点検日) に
 * 触れたカードだけを LINE で知らせる。何も起きていなければ黙る。
 *
 *  - 判定は当日の高値・安値 (ザラ場で触れて戻った日も拾う)
 *  - 同じ知らせは繰り返さない (card.notified。線を変えると消える)
 *  - 保有に付けたカードは、売り切ったら自動で閉じる
 *  - 月曜だけ: 出口が未宣言の保有 (NISA の🌳以外) を 1 行で知らせる
 *  - 知らせた内容は users/{uid}/playCardEvents に残す (後で答え合わせするための台帳)
 *  - Cavka は注文を出さない
 *
 * 認証: Bearer CRON_SECRET または x-api-key MCP_API_KEY。?dry=1 で送信も書き込みもせず判定だけ返す。
 */
export const maxDuration = 300;
export const dynamic = "force-dynamic";

const FALLBACK_EMAIL = "make.some.noise6984@gmail.com";

export async function GET(req: NextRequest) {
  const auth = req.headers.get("authorization");
  const apiKey = req.headers.get("x-api-key");
  const ok =
    (process.env.CRON_SECRET && auth === `Bearer ${process.env.CRON_SECRET}`) ||
    (process.env.MCP_API_KEY && apiKey === process.env.MCP_API_KEY);
  if (!ok) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const dry = req.nextUrl.searchParams.get("dry") === "1";
  const db = getAdminDb();
  const today = jstToday();
  const isMonday = new Date(`${today}T00:00:00Z`).getUTCDay() === 1;
  const emails = (process.env.CAVKA_CRON_EMAILS ?? FALLBACK_EMAIL).split(",").map((e) => e.trim()).filter(Boolean);
  const results: Record<string, unknown>[] = [];

  for (const email of emails) {
    try {
      const uid = await resolveUidByEmail(email);
      if (!uid) { results.push({ email, ok: false, error: "user not found" }); continue; }
      const userRef = db.collection("users").doc(uid);
      const [cardSnap, holdSnap] = await Promise.all([
        userRef.collection("playCards").where("status", "==", "active").get(),
        userRef.collection("holdings").get(),
      ]);

      // 保有: 銘柄ごとの加重平均単価と層
      const held = new Map<string, { name: string; shares: number; cost: number; nonCore: boolean }>();
      for (const d of holdSnap.docs) {
        const h = d.data();
        const shares = Number(h.shares ?? 0);
        if (!h.ticker || !(shares > 0)) continue;
        const layer = (h.layer as string | undefined) ?? (h.account === "nisa" ? "core" : null);
        const cur = held.get(h.ticker) ?? { name: String(h.name ?? h.ticker), shares: 0, cost: 0, nonCore: false };
        cur.shares += shares;
        cur.cost += shares * Number(h.avgCost ?? 0);
        if (layer !== "core") cur.nonCore = true;
        held.set(h.ticker, cur);
      }

      const cards = cardSnap.docs.map((d) => ({ ...(d.data() as PlayCard), ticker: d.id }));
      const quotes = new Map<string, CardQuote | null>();
      await Promise.all(cards.map(async (c) => { quotes.set(c.ticker, await fetchCardQuote(c.ticker, c.market)); }));

      const fired: { card: PlayCard; events: CardEvent[]; q: CardQuote | null; pnlPct: number | null }[] = [];
      const closed: string[] = [];
      for (const card of cards) {
        const h = held.get(card.ticker);
        // 保有に付けたカードで、もう持っていない → 閉じる (売った後に撤退線の通知が来ても意味がない)
        if ((card.source ?? "holding") === "holding" && !h) {
          closed.push(card.ticker);
          if (!dry) await userRef.collection("playCards").doc(card.ticker).update({ status: "closed", closedAt: new Date().toISOString(), closeReason: "sold" });
          continue;
        }
        const q = quotes.get(card.ticker) ?? null;
        const events = evaluateCard(card, q, today);
        if (events.length === 0) continue;
        const avg = h && h.shares > 0 ? h.cost / h.shares : null;
        fired.push({ card, events, q, pnlPct: avg && q ? ((q.price - avg) / avg) * 100 : null });
      }

      // 月曜だけ: 出口が未宣言の保有 (🌳以外)
      const cardTickers = new Set(cards.map((c) => c.ticker));
      const uncovered = [...held.entries()].filter(([t, h]) => h.nonCore && !cardTickers.has(t)).map(([t, h]) => `${h.name} (${t})`);
      let nudge: string | null = null;
      if (isMonday && uncovered.length > 0) {
        const metaRef = userRef.collection("settings").doc("playWatch");
        const last = (await metaRef.get()).data()?.lastNudge as string | undefined;
        if (last !== today) {
          nudge = `🗺 出口をまだ決めていない保有: ${uncovered.join("、")}\n資産ページの銘柄の下から 1 タップで作れます。`;
          if (!dry) await metaRef.set({ lastNudge: today }, { merge: true });
        }
      }

      const messages = fired.map((f) => buildCardMessage(f.card, f.events, f.q, f.pnlPct));
      if (nudge) messages.push(nudge);

      let lineSent = false;
      let lineError: string | null = null;
      if (!dry && messages.length > 0) {
        const creds = await getUserLineCreds(uid);
        if (creds) {
          const r = await sendLineMessage(creds.token, creds.lineUserId, messages.join("\n\n━━━━━━━━━━\n\n").slice(0, 4800));
          lineSent = r.ok;
          if (!r.ok) lineError = r.message;
        } else lineError = "LINE 未設定";

        // 通知済みの記録と台帳。LINE が失敗しても画面 (資産ページ) には出るので記録は残す
        const batch = db.batch();
        for (const f of fired) {
          const patch: Record<string, string> = {};
          for (const e of f.events) patch[`notified.${e.key}`] = today;
          batch.update(userRef.collection("playCards").doc(f.card.ticker), patch);
          batch.set(userRef.collection("playCardEvents").doc(), {
            ticker: f.card.ticker, name: f.card.name, date: today, at: new Date().toISOString(),
            events: f.events.map((e) => ({ key: e.key, level: e.level, title: e.title })),
            price: f.q?.price ?? null, dist25Pct: f.q?.dist25Pct ?? null, pnlPct: f.pnlPct,
            card: summarizeCard(f.card), lineSent,
          });
        }
        await batch.commit();
      }

      results.push({
        email, ok: true, cards: cards.length, closed,
        fired: fired.map((f) => ({ ticker: f.card.ticker, events: f.events.map((e) => e.key) })),
        uncovered, nudged: Boolean(nudge), lineSent, lineError,
        ...(dry ? { preview: messages } : {}),
      });
    } catch (err) {
      results.push({ email, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return NextResponse.json({ ok: true, dry, today, results });
}
