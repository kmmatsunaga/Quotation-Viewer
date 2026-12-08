import { NextRequest, NextResponse } from "next/server";
import { BigQuery } from "@google-cloud/bigquery";
import { getAdminAuth, getAdminDb } from "@/lib/firebase-admin";
import { getCronOrigin } from "@/lib/cron-origin";
import { getJpNameMap } from "@/lib/jp-stocks-cache";
import { sendLineMessage } from "@/lib/line-notify";
import { positionOf, summarizeCard, type PlayCard } from "@/lib/play-card";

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
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;

/**
 * 🌡 市場の雰囲気 (2026-09-14 ユーザー要望「保有以外の話題も欲しい。どんな雰囲気か」)
 * daily_features の最新5営業日から、騰落・高値安値銘柄数・出来高の中央値と、
 * セクター循環 (当日/5日/20日の上位・下位) を取る。売買代金1億以上の銘柄のみ。
 */
async function fetchMood(): Promise<unknown> {
  try {
    const raw = process.env.BQ_SERVICE_ACCOUNT_JSON;
    if (!raw) return { error: "BQ_SERVICE_ACCOUNT_JSON is not set" };
    const bq = new BigQuery({ projectId: BQ_PROJECT, credentials: JSON.parse(raw) });
    const [[breadth], [sectors]] = await Promise.all([
      bq.query({
        location: "asia-northeast1",
        query: `
          WITH days AS (SELECT DISTINCT date FROM \`${P}.daily_features\` ORDER BY date DESC LIMIT 5)
          SELECT FORMAT_DATE('%Y-%m-%d', date) AS date, COUNT(*) AS n,
                 COUNTIF(dayChangePct > 0) AS up, COUNTIF(dayChangePct < 0) AS down,
                 COUNTIF(isHigh20) AS high20, COUNTIF(isLow20) AS low20,
                 COUNTIF(isHigh60) AS high60, COUNTIF(isLow60) AS low60,
                 ROUND(APPROX_QUANTILES(dayChangePct, 2)[OFFSET(1)], 2) AS medianChangePct,
                 ROUND(APPROX_QUANTILES(volumeRatio, 2)[OFFSET(1)], 2) AS medianVolumeRatio,
                 ROUND(AVG(nikkeiChangePct), 2) AS nikkeiChangePct
          FROM \`${P}.daily_features\`
          WHERE date IN (SELECT date FROM days) AND turnover >= 1e8
          GROUP BY date ORDER BY date DESC`,
      }),
      bq.query({
        location: "asia-northeast1",
        query: `
          WITH latest AS (SELECT MAX(date) AS d FROM \`${P}.daily_features\`)
          SELECT sector, COUNT(*) AS n,
                 ROUND(AVG(dayChangePct), 2) AS chg1,
                 ROUND(AVG(ret5dPct), 2) AS chg5,
                 ROUND(AVG(ret20dPct), 2) AS chg20
          FROM \`${P}.daily_features\`, latest
          WHERE date = latest.d AND turnover >= 1e8 AND sector IS NOT NULL
          GROUP BY sector HAVING n >= 5
          ORDER BY chg1 DESC`,
      }),
    ]);
    const sec = sectors as { sector: string; n: number; chg1: number; chg5: number; chg20: number }[];
    const by20 = [...sec].sort((a, b) => b.chg20 - a.chg20);
    return {
      note: "売買代金1億円以上の銘柄が母集団。breadth は直近5営業日 (新しい順)。sectors は当日騰落の上位/下位と、20日リターンの上位/下位 (循環の主役と脇役)",
      breadth,
      sectors: {
        todayTop: sec.slice(0, 6), todayBottom: sec.slice(-6).reverse(),
        month20Top: by20.slice(0, 6), month20Bottom: by20.slice(-6).reverse(),
      },
    };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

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
    // 日付は取引所のタイムゾーンで数える (米国の指数を JST で数えると日付がずれる)
    const off = Number(r?.meta?.gmtoffset ?? 9 * 3600);
    const dayOf = (sec: number) => new Date((sec + off) * 1000).toISOString().slice(0, 10);
    const lastBar = pts[pts.length - 1], prevBar = pts[pts.length - 2];
    // 2026-10-02 修正: Yahoo の日足は確定が遅れることがあり、朝7:30の時点で ^N225 の
    // 前日の足がまだ無い日があった (ブリーフィングが2日続けて「日経が1日遅れ」と指摘)。
    // meta の最新値 (regularMarketPrice/Time) が最後の足より新しい日付なら、そちらを最新として使う。
    const mp = Number(r?.meta?.regularMarketPrice);
    const mt = Number(r?.meta?.regularMarketTime);
    if (isFinite(mp) && mp > 0 && isFinite(mt) && dayOf(mt) > dayOf(lastBar.t)) {
      return {
        last: Math.round(mp * 100) / 100,
        changePct: Math.round(((mp / lastBar.c) - 1) * 10000) / 100,
        date: dayOf(mt),
      };
    }
    return {
      last: Math.round(lastBar.c * 100) / 100,
      changePct: prevBar ? Math.round(((lastBar.c / prevBar.c) - 1) * 10000) / 100 : null,
      date: dayOf(lastBar.t),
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
    const [prices, compass, ops, events, riskFlags, patterns, mood, ...marketSnaps] = await Promise.all([
      Promise.all(holdings.map((h) => yfSnapshot(h.market === "JP" ? `${h.ticker}.T` : h.ticker))),
      getJson(`${origin}/api/market-compass`),
      getJson(`${origin}/api/ops/health`),
      // 30日先まで: 「今後どんなイベントがあるか」を地図として渡す (macro[].playbook に読み方つき)。
      // 14日だと米指標の間隔 (月1回) に届かず空になる日が多い (2026-09-14 実測で0件)
      getJson(`${origin}/api/events/horizon?days=30${tickersParam ? `&tickers=${tickersParam}` : ""}`),
      tickersParam ? getJson(`${origin}/api/stocks/risk-flags?tickers=${tickersParam}`) : Promise.resolve({ flags: [] }),
      tickersParam ? getJson(`${origin}/api/stocks/patterns?tickers=${tickersParam}`) : Promise.resolve({ patterns: {} }),
      fetchMood(),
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

    // 6. 🗺 作戦カード: 本人が先に決めた出口・前提と、その現在地 (線まであと何 %、期限まで何営業日)
    const cardSnap = await db.collection("users").doc(uid).collection("playCards").where("status", "==", "active").get();
    const playCards = cardSnap.docs.map((d) => {
      const c = { ...(d.data() as PlayCard), ticker: d.id };
      const h = holdingsWithPx.find((x) => x.ticker === c.ticker);
      const pos = positionOf(c, h?.last != null ? { price: h.last, dist25Pct: null } : null, today);
      const r1 = (v: number | null) => (v == null ? null : Math.round(v * 10) / 10);
      return {
        ticker: c.ticker, name: c.name, mode: c.mode, summary: summarizeCard(c),
        reason: c.reason, thesis: c.thesis, breakIf: c.breakIf,
        toTakeProfitPct: r1(pos.toTakeProfitPct), toStopLossPct: r1(pos.toStopLossPct),
        daysToDeadline: pos.daysToDeadline, daysToReview: pos.daysToReview,
      };
    });
    const carded = new Set(playCards.map((c) => c.ticker));
    const holdingsWithoutCard = [...new Set(holdings.filter((h) => !carded.has(h.ticker) && h.account !== "nisa").map((h) => `${h.name} (${h.ticker})`))];

    return NextResponse.json({
      ok: true,
      generatedAt: new Date().toISOString(),
      today,
      market: { n225, spx, ixic, sox, usdjpy, wti, vix, us10y },
      regime: {
        date: regime.date ?? null, low60Pct: regime.low60Pct ?? null, low20Pct: regime.low20Pct ?? null, high60Pct: regime.high60Pct ?? null,
        // 潮位の向き: 直近10営業日の履歴 (上がっている=洗い流しが深まっている)
        history: ((regime.history ?? []) as { date: string; low60Pct: number }[]).slice(-10),
      },
      mood,
      compass: (compass as { compass?: unknown }).compass ?? compass,
      holdings: holdingsWithPx,
      recentTransactions: txSnap.docs.map((d) => { const t = d.data(); return { date: t.date, type: t.type, ticker: t.ticker, name: t.name, shares: t.shares, price: t.price, account: t.account ?? null }; }),
      /** 作戦カード: 本人が決めた線。ここに無いことを勝手に出口として語らない */
      playCards,
      holdingsWithoutCard,
      ifThenRules: rulesSnap.docs.map((d) => { const r = d.data(); delete r.createdAt; return { id: d.id, ...r }; }),
      riskFlags: ((riskFlags as { flags?: { ticker: string }[] }).flags ?? []).map((f) => ({
        ...f, name: holdings.find((h) => h.ticker === f.ticker)?.name ?? names.get(f.ticker) ?? f.ticker,
      })),
      // patterns API の name は Yahoo の英語名 (JAPAN PETROLEUM EXPLORATION CO)。日本語名に差し替える。
      // 2026-09-15 ユーザー指摘「銘柄コードの表現は分かりにくい」— 材料側から名前を徹底する
      patterns: Object.fromEntries(
        Object.entries((patterns as { patterns?: Record<string, { name?: string }> }).patterns ?? {}).map(([t, v]) => [
          t, { ...v, name: holdings.find((h) => h.ticker === t)?.name ?? names.get(t) ?? v?.name ?? t },
        ]),
      ),
      /** 銘柄コード → 会社名 (本文で必ず「会社名(コード)」と書くための辞書。おすすめ・保有・取引の全銘柄) */
      nameOf: Object.fromEntries([
        ...holdings.map((h) => [h.ticker, h.name]),
        ...Object.values(horizons).flat().map((p) => [p.ticker, p.name]),
        ...txSnap.docs.map((d) => [d.data().ticker as string, (d.data().name as string) ?? names.get(d.data().ticker) ?? d.data().ticker]),
      ].filter(([t, n]) => t && n)),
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
