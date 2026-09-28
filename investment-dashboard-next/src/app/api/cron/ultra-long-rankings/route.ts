import { NextRequest, NextResponse } from "next/server";
import { getAdminDb } from "@/lib/firebase-admin";
import { NIKKEI225 } from "@/lib/nikkei225";
import { SP500 } from "@/lib/sp500";
import { getCronOrigin } from "@/lib/cron-origin";
import { scoreUltraLong, type UltraResult } from "@/lib/ultra-long-score";
import type { FundamentalData } from "@/app/api/stocks/fundamentals/route";

/**
 * GET /api/cron/ultra-long-rankings — 🗻 超長期 (10年以上) ランキング
 *
 * 週1 (日曜 JST 09:00 = UTC 0:00 Sun)。日経225 + S&P500 のファンダメンタルを
 * /api/stocks/fundamentals から 20銘柄ずつ取り、「10年持てる資格」を採点して
 * meta/ultra_long_rankings に保存する。/api/rankings/score が短中長にマージして返す。
 *
 * 週1で足りる理由: 測っているのは財務体質で、日々は動かない。
 */

const CRON_SECRET = process.env.CRON_SECRET;
export const maxDuration = 300;
export const dynamic = "force-dynamic";

export interface UltraEntry {
  ticker: string;
  name: string;
  market: "JP" | "US";
  price: number | null;
  ultra: number | null;            // v2: 体力50 + 時間の証拠50 の合成
  grades: UltraResult["grades"];   // いまの体力の5因子 (合計100)
  body?: number;                   // いまの体力の合計 (100点満点)
  evidence?: { age: number; dividends: number; crisis: number; compound: number };  // 時間の証拠 (合計50)
  facts?: unknown;                 // 上場年数・連続配当・最大DD 等の生の事実
  failedGates: string[];
  notes: string[];
}

export async function GET(req: NextRequest) {
  const dry = req.nextUrl.searchParams.get("dry") === "1";
  const authHeader = req.headers.get("authorization");
  // Vercel Cron (Bearer CRON_SECRET) か、手動実行 (x-api-key = MCP_API_KEY。daily-recommend と同じ流儀)
  const apiKey = req.headers.get("x-api-key");
  const byApiKey = Boolean(apiKey && process.env.MCP_API_KEY && apiKey === process.env.MCP_API_KEY);
  if (!dry && !byApiKey && CRON_SECRET && authHeader !== `Bearer ${CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const origin = getCronOrigin(req);
  const startedAt = Date.now();
  const limitParam = Number(req.nextUrl.searchParams.get("limit") ?? "0");

  const universe = [
    ...NIKKEI225.map((s) => ({ ticker: s.ticker, name: s.name, market: "JP" as const })),
    ...SP500.map((s) => ({ ticker: s.ticker, name: s.name, market: "US" as const })),
  ].slice(0, limitParam > 0 ? limitParam : undefined);

  // 🔰🗼 の関門 (日本株のみ。300件ずつ)
  const jp = universe.filter((u) => u.market === "JP").map((u) => u.ticker);
  const flags = new Map<string, { young: boolean; crowded: boolean }>();
  for (let i = 0; i < jp.length; i += 300) {
    try {
      const res = await fetch(`${origin}/api/stocks/risk-flags?tickers=${jp.slice(i, i + 300).join(",")}`, { cache: "no-store" });
      if (res.ok) {
        const j = await res.json();
        for (const f of (j.flags ?? []) as { ticker: string; young: boolean; crowded: boolean }[]) flags.set(f.ticker, { young: f.young, crowded: f.crowded });
      }
    } catch { /* 関門データが無くても採点は続ける */ }
  }

  const entries: UltraEntry[] = [];
  let errors = 0;
  const BATCH = 20;
  for (let i = 0; i < universe.length; i += BATCH) {
    if (Date.now() - startedAt > 260_000) { console.warn(`[ultra-long] time budget exceeded at i=${i}`); break; }
    const batch = universe.slice(i, i + BATCH);
    try {
      const res = await fetch(`${origin}/api/stocks/fundamentals?tickers=${batch.map((b) => b.ticker).join(",")}`, {
        cache: "no-store", signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) { errors += batch.length; continue; }
      const j = (await res.json()) as { fundamentals: Record<string, FundamentalData> };
      for (const b of batch) {
        const f = j.fundamentals?.[b.ticker];
        if (!f) { errors++; continue; }
        const fl = flags.get(b.ticker);
        const r = scoreUltraLong({
          ticker: b.ticker, market: b.market, marketCap: f.marketCap || null,
          trailingPE: f.trailingPE, pbr: f.pbr, roe: f.roe, operatingMargin: f.operatingMargin,
          debtToEquity: f.debtToEquity, currentRatio: f.currentRatio, netCash: f.netCash,
          revenueGrowth: f.revenueGrowth, epsTrailing: f.epsTrailing,
          dividendYield: f.dividendYield, payoutRatio: f.payoutRatio,
          young: fl?.young, crowded: fl?.crowded, sector: [f.sector, f.industry].filter(Boolean).join(" / ") || null,
        });
        entries.push({ ticker: b.ticker, name: f.name || b.name, market: b.market, price: f.price || null, ultra: r.score, grades: r.grades, failedGates: r.failedGates, notes: r.notes });
      }
    } catch { errors += batch.length; }
    // Yahoo への礼儀 (fundamentals は1銘柄1リクエスト)
    await new Promise((r) => setTimeout(r, 600));
  }

  // ── v2: 時間の証拠 (10年の週足 + 配当・分割イベント) を関門通過銘柄だけ取り、体力50+証拠50 に合成 ──
  const { fetchHistoryFacts, scoreEvidence } = await import("@/lib/ultra-long-history");
  const { combineUltra } = await import("@/lib/ultra-long-score");
  const targets = entries.filter((e) => e.ultra != null);
  const CONC = 6;
  for (let i = 0; i < targets.length; i += CONC) {
    if (Date.now() - startedAt > 270_000) { console.warn(`[ultra-long] history time budget exceeded at i=${i}`); break; }
    await Promise.all(targets.slice(i, i + CONC).map(async (e) => {
      const facts = await fetchHistoryFacts(e.market === "JP" ? `${e.ticker}.T` : e.ticker);
      const ev = scoreEvidence(facts);
      const body = e.ultra as number;                 // v1 の5因子 (いまの体力、100点満点)
      e.body = body;
      e.evidence = ev.grades;
      e.facts = ev.facts;
      e.ultra = combineUltra(body, ev.total);
      e.notes = [...e.notes.slice(0, 2), ...ev.notes.slice(0, 3)];
    }));
  }

  const qualified = entries.filter((e) => e.ultra != null).length;
  if (dry) {
    return NextResponse.json({ ok: true, dry: true, processed: entries.length, qualified, errors, elapsedMs: Date.now() - startedAt, top: [...entries].filter((e) => e.ultra != null).sort((a, b) => (b.ultra ?? 0) - (a.ultra ?? 0)).slice(0, 15) });
  }

  const db = getAdminDb();
  await db.collection("meta").doc("ultra_long_rankings").set({
    entries, processed: entries.length, qualified, errors,
    universe: { jp: jp.length, us: universe.length - jp.length, total: universe.length },
    elapsedMs: Date.now() - startedAt,
    updatedAt: new Date().toISOString(),
  });
  return NextResponse.json({ ok: true, processed: entries.length, qualified, errors, elapsedMs: Date.now() - startedAt });
}
