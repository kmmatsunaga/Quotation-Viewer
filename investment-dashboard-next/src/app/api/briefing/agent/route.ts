import { NextRequest, NextResponse } from "next/server";
import { getAdminAuth, getAdminDb } from "@/lib/firebase-admin";
import { getCronOrigin } from "@/lib/cron-origin";
import { getJpNameMap } from "@/lib/jp-stocks-cache";
import { sendLineMessage } from "@/lib/line-notify";

/**
 * 🤖 朝のAIブリーフィング — クラウドルーティン (Claude Code, Opus 5) との受け口
 *
 * 背景 (2026-09-14): 「PCが閉じていても、毎朝Cavkaのデータと世の中の動向を踏まえて
 * 分析してほしい」。頭脳は Anthropic クラウドのルーティン、手足はこのAPI。
 *
 *   GET  /api/briefing/agent?email=...   → 材料の束 (保有・レジーム・おすすめ・Arena・ops・イベント…)
 *   POST /api/briefing/agent             → 書き上がった分析を保存 + LINE短縮版を送る
 *
 * 認証は専用の BRIEFING_API_KEY (x-briefing-key)。MCP_API_KEY とは分ける —
 * クラウド側に持たせる鍵は「読む + ブリーフィングを投稿する」以外に何もできない方がよい。
 *
 * 設計上の決めごと:
 *  - 材料は【一度の GET で全部】返す。ルーティン側の往復を減らし、何を見たかを固定する
 *  - 事実の選別はここ (コード) がやり、頭脳には編集と言語化だけをさせる
 *  - 前日のブリーフィングも同梱する (「昨日こう言った」の答え合わせをさせるため)
 */

export const dynamic = "force-dynamic";
export const maxDuration = 120;

const KEY = process.env.BRIEFING_API_KEY;
const YF = { "User-Agent": "Mozilla/5.0" };

function authorized(req: NextRequest): boolean {
  const k = req.headers.get("x-briefing-key");
  return Boolean(KEY && k && k === KEY);
}

async function resolveUid(email: string | null): Promise<string | null> {
  if (!email) return null;
  try { return (await getAdminAuth().getUserByEmail(email)).uid; } catch { return null; }
}

const jstToday = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);

/** Yahoo chart から直近2本の終値 → {last, changePct} */
async function yfSnapshot(symbol: string): Promise<{ last: number | null; changePct: number | null; date: string | null }> {
  try {
    const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=10d&interval=1d`, { headers: YF, cache: "no-store" });
    if (!res.ok) return { last: null, changePct: null, date: null };
    const j = await res.json();
    const r = j?.chart?.result?.[0];
    const ts: number[] = r?.timestamp ?? [];
    const closes: (number | null)[] = r?.indicators?.quote?.[0]?.close ?? [];
    const pts = ts.map((t, i) => ({ t, c: closes[i] })).filter((p) => typeof p.c === "number" && isFinite(p.c as number)) as { t: number; c: number }[];
    if (pts.length === 0) return { last: null, changePct: null, date: null };
    const last = pts[pts.length - 1], prev = pts[pts.length - 2];
    return {
      last: Math.round(last.c * 100) / 100,
      changePct: prev ? Math.round(((last.c / prev.c) - 1) * 10000) / 100 : null,
      date: new Date(last.t * 1000 + 9 * 3600 * 1000).toISOString().slice(0, 10),
    };
  } catch {
    return { last: null, changePct: null, date: null };
  }
}

async function getJson(url: string): Promise<unknown> {
  try {
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    return await res.json();
  } catch (e) {
    return { error: (e as Error).message };
  }
}

// ── GET: 材料の束 ────────────────────────────────────

export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const uid = await resolveUid(req.nextUrl.searchParams.get("email"));
  if (!uid) return NextResponse.json({ error: "email required / unknown user" }, { status: 400 });

  const db = getAdminDb();
  const origin = getCronOrigin(req);
  const today = jstToday();

  try {
    // 1. 保有 (口座区分つき) と直近の取引
    const [holdSnap, txSnap, rulesSnap, recSnap, arenaSnap, regimeSnap, names, prevBriefSnap] = await Promise.all([
      db.collection("users").doc(uid).collection("holdings").get(),
      db.collection("users").doc(uid).collection("transactions").orderBy("date", "desc").limit(15).get(),
      db.collection("users").doc(uid).collection("ifThenRules").get(),
      db.collection("users").doc(uid).collection("dailyRecommendations").orderBy("generatedAt", "desc").limit(1).get(),
      db.collection("users").doc(uid).collection("arenaGames").where("status", "==", "active").get(),
      db.collection("meta").doc("regime_gauge").get(),
      getJpNameMap().catch(() => new Map<string, string>()),
      db.collection("users").doc(uid).collection("aiBriefings").orderBy("date", "desc").limit(1).get(),
    ]);

    const holdings = holdSnap.docs.map((d) => {
      const h = d.data();
      return {
        ticker: h.ticker as string, name: (h.name as string) || names.get(h.ticker) || h.ticker,
        shares: h.shares as number, avgCost: h.avgCost as number, market: (h.market as string) ?? "JP",
        account: (h.account as string) ?? "specific", purchaseDate: (h.purchaseDate as string) ?? null,
        memo: (h.memo as string) ?? "",
      };
    });
    const jpTickers = holdings.filter((h) => h.market === "JP").map((h) => h.ticker);

    // 2. 保有の現在値 (Yahoo) + 各種内部API (並列)
    const tickersParam = jpTickers.join(",");
    const [prices, compass, ops, events, riskFlags, patterns, ...marketSnaps] = await Promise.all([
      Promise.all(holdings.map((h) => yfSnapshot(h.market === "JP" ? `${h.ticker}.T` : h.ticker))),
      getJson(`${origin}/api/market-compass`),
      getJson(`${origin}/api/ops/health`),
      getJson(`${origin}/api/events/horizon?days=7${tickersParam ? `&tickers=${tickersParam}` : ""}`),
      tickersParam ? getJson(`${origin}/api/stocks/risk-flags?tickers=${tickersParam}`) : Promise.resolve({ flags: [] }),
      tickersParam ? getJson(`${origin}/api/stocks/patterns?tickers=${tickersParam}`) : Promise.resolve({ patterns: {} }),
      yfSnapshot("^N225"), yfSnapshot("^GSPC"), yfSnapshot("^IXIC"), yfSnapshot("^SOX"),
      yfSnapshot("JPY=X"), yfSnapshot("CL=F"), yfSnapshot("^VIX"), yfSnapshot("^TNX"),
    ]);
    const [n225, spx, ixic, sox, usdjpy, wti, vix, us10y] = marketSnaps;

    const holdingsWithPx = holdings.map((h, i) => {
      const px = prices[i];
      const mv = px.last != null ? px.last * h.shares : null;
      const cost = h.avgCost * h.shares;
      return {
        ...h,
        last: px.last, dayChangePct: px.changePct, priceDate: px.date,
        pnl: mv != null ? Math.round(mv - cost) : null,
        pnlPct: px.last != null && h.avgCost > 0 ? Math.round((px.last / h.avgCost - 1) * 1000) / 10 : null,
      };
    });

    // 3. Arena: 各ラウンドの順位表 (上位5・下位3・あなた・Cavka・退場数)
    const arena = await Promise.all(arenaSnap.docs.map(async (gd) => {
      const g = gd.data();
      const navSnap = await gd.ref.collection("nav").orderBy("date", "desc").limit(1).get();
      const navs = (navSnap.docs[0]?.data()?.navs ?? {}) as Record<string, number>;
      const navDate = (navSnap.docs[0]?.data()?.date as string) ?? null;
      const roster = (g.roster ?? []) as { id: string; label: string; emoji: string; kind: string; species?: string }[];
      const players = (g.players ?? {}) as Record<string, { memo?: { eliminated?: string } }>;
      const ranked = roster
        .map((p) => ({ id: p.id, label: `${p.emoji}${p.label}`, kind: p.kind, species: p.species ?? null, nav: navs[p.id] ?? g.capital, eliminated: Boolean(players[p.id]?.memo?.eliminated) }))
        .sort((a, b) => b.nav - a.nav)
        .map((p, i) => ({ ...p, rank: i + 1, retPct: Math.round((p.nav / g.capital - 1) * 1000) / 10 }));
      const me = ranked.find((p) => p.id === "you"), cavka = ranked.find((p) => p.id === "cavka");
      return {
        name: g.name, mode: g.mode ?? "classic", startDate: g.startDate, endDate: g.endDate, capital: g.capital,
        players: roster.length, navDate,
        top: ranked.slice(0, 5), bottom: ranked.slice(-3),
        you: me ?? null, cavka: cavka ?? null,
        eliminated: ranked.filter((p) => p.eliminated).length,
      };
    }));

    // 4. おすすめ (最新) — 短期/中期/長期の顔ぶれ (理由つき)
    const rec = recSnap.docs[0]?.data();
    const horizons = (rec?.horizons ?? {}) as Record<string, { ticker: string; name: string; score?: number; reasons?: string[]; caution?: string }[]>;
    const recommendations = Object.fromEntries(
      Object.entries(horizons).map(([k, list]) => [k, (list ?? []).slice(0, 6).map((p) => ({ ticker: p.ticker, name: p.name, score: p.score ?? null, reasons: (p.reasons ?? []).slice(0, 3), caution: p.caution ?? null }))]),
    );

    // 5. ops: 異常だけ + ウォークフォワード待ち行列
    const opsJ = ops as { checks?: { key: string; label: string; status: string; lastDate: string | null }[]; queue?: unknown[]; worst?: string; error?: string };
    const opsSummary = {
      worst: opsJ.worst ?? null,
      problems: (opsJ.checks ?? []).filter((c) => c.status !== "ok").map((c) => ({ key: c.key, label: c.label, status: c.status, lastDate: c.lastDate })),
      walkforwardQueue: opsJ.queue ?? [],
      error: opsJ.error ?? null,
    };

    const regime = regimeSnap.data() ?? {};
    const prev = prevBriefSnap.docs[0]?.data() ?? null;

    return NextResponse.json({
      ok: true,
      generatedAt: new Date().toISOString(),
      today,
      market: { n225, spx, ixic, sox, usdjpy, wti, vix, us10y },
      regime: { date: regime.date ?? null, low60Pct: regime.low60Pct ?? null, high60Pct: regime.high60Pct ?? null },
      compass: (compass as { compass?: unknown }).compass ?? compass,
      holdings: holdingsWithPx,
      recentTransactions: txSnap.docs.map((d) => { const t = d.data(); return { date: t.date, type: t.type, ticker: t.ticker, name: t.name, shares: t.shares, price: t.price, account: t.account ?? null }; }),
      ifThenRules: rulesSnap.docs.map((d) => { const r = d.data(); delete r.createdAt; return { id: d.id, ...r }; }),
      riskFlags: (riskFlags as { flags?: unknown[] }).flags ?? [],
      patterns: (patterns as { patterns?: Record<string, unknown> }).patterns ?? {},
      events,
      recommendations: { generatedAt: rec?.generatedAt ?? null, ...recommendations },
      arena,
      ops: opsSummary,
      previousBriefing: prev ? { date: prev.date, headline: prev.headline, doNots: prev.doNots ?? [], questions: prev.questions ?? [] } : null,
    });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}

// ── POST: ブリーフィングの保存 + LINE ────────────────

interface BriefingBody {
  email: string;
  date?: string;
  headline: string;                               // 1行の見出し
  sections: { title: string; body: string }[];    // 本文 (Markdown可)
  holdingsCheck?: { ticker: string; name?: string; verdict: string; note: string }[];
  doNots?: string[];                              // 今日やらないこと
  questions?: string[];                           // Cavkaからあなたへの問い
  lineSummary: string;                            // LINE用短縮版 (600字以内目安)
  model?: string;
  sources?: string[];                             // 参照したURL等
}

export async function POST(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = (await req.json().catch(() => null)) as BriefingBody | null;
  if (!body?.email || !body.headline || !Array.isArray(body.sections) || !body.lineSummary) {
    return NextResponse.json({ error: "email, headline, sections[], lineSummary required" }, { status: 400 });
  }
  const uid = await resolveUid(body.email);
  if (!uid) return NextResponse.json({ error: "unknown user" }, { status: 400 });

  const db = getAdminDb();
  const date = body.date && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : jstToday();
  const doc = {
    date,
    headline: String(body.headline).slice(0, 200),
    sections: body.sections.slice(0, 12).map((s) => ({ title: String(s.title).slice(0, 80), body: String(s.body).slice(0, 6000) })),
    holdingsCheck: (body.holdingsCheck ?? []).slice(0, 30),
    doNots: (body.doNots ?? []).slice(0, 8).map(String),
    questions: (body.questions ?? []).slice(0, 5).map(String),
    lineSummary: String(body.lineSummary).slice(0, 1500),
    model: body.model ?? null,
    sources: (body.sources ?? []).slice(0, 20).map(String),
    createdAt: new Date().toISOString(),
  };
  await db.collection("users").doc(uid).collection("aiBriefings").doc(date).set(doc);

  // LINE 短縮版 (認証情報は morning-agent と同じ settings/*)
  let lineSent = false, lineError: string | null = null;
  try {
    const [tokenSnap, userIdSnap] = await Promise.all([
      db.collection("users").doc(uid).collection("settings").doc("lineChannelAccessToken").get(),
      db.collection("users").doc(uid).collection("settings").doc("lineUserId").get(),
    ]);
    const token = tokenSnap.data()?.value as string | undefined;
    const lineUserId = userIdSnap.data()?.value as string | undefined;
    if (token && lineUserId) {
      const r = await sendLineMessage(token, lineUserId, `🐦 Cavka 朝のブリーフィング ${date}\n${doc.headline}\n\n${doc.lineSummary}\n\n→ 全文は /briefing`);
      lineSent = r.ok;
      if (!r.ok) lineError = r.message ?? "send failed";
    } else {
      lineError = "no LINE credentials in settings";
    }
  } catch (e) {
    lineError = (e as Error).message;
  }

  return NextResponse.json({ ok: true, date, saved: true, lineSent, ...(lineError ? { lineError } : {}) });
}
