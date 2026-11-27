/**
 * 🌟 おすすめ履歴の全期間集計 (ローカル実行、読み取りのみ)
 *
 *   npx tsx scripts/recommend-tally.mts [--horizon mid] [--email xxx]
 *
 * users/{uid}/dailyRecommendations の全日分を読み、各時間軸の推薦銘柄を
 * Yahoo 日足で「推薦日の始値 → 満期日の終値 (満期前なら直近終値)」で評価する。
 * recommend-eval cron と同じ定義 (罠1〜4 は src/lib/recommend-eval.ts 参照) だが、
 * (a) 直近 90 日に限らず全期間、(b) 満期前の日も「途中経過」として出す。
 * 結果は JSON を scratchpad に書き、要約を標準出力に出す。
 */
import { readFileSync, writeFileSync } from "fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { EVAL_WINDOW, type Horizon } from "../src/lib/recommend-eval";

const args = process.argv.slice(2);
const argOf = (k: string, d: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const HORIZON = argOf("--horizon", "mid") as Horizon;
const EMAIL = argOf("--email", "make.some.noise6984@gmail.com");
const OUT = argOf("--out", "");

let raw = readFileSync("./.env.local", "utf-8").match(/FIREBASE_SERVICE_ACCOUNT_KEY=(.+)/)![1].trim();
if ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"'))) raw = raw.slice(1, -1);
initializeApp({ credential: cert(JSON.parse(raw)) });
const db = getFirestore();

interface Bar { date: string; open: number; close: number }
const YF_HEADERS = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" };
const barCache = new Map<string, Bar[]>();
async function fetchBars(sym: string): Promise<Bar[]> {
  if (barCache.has(sym)) return barCache.get(sym)!;
  let out: Bar[] = [];
  try {
    const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${sym}?range=2y&interval=1d`, { headers: YF_HEADERS });
    if (res.ok) {
      const j = await res.json();
      const r = j?.chart?.result?.[0];
      const ts: number[] = r?.timestamp ?? [];
      const q = r?.indicators?.quote?.[0];
      const off: number = r?.meta?.gmtoffset ?? 0;
      for (let i = 0; i < ts.length; i++) {
        const o = q?.open?.[i], c = q?.close?.[i];
        if (typeof o !== "number" || typeof c !== "number") continue;
        out.push({ date: new Date((ts[i] + off) * 1000).toISOString().slice(0, 10), open: o, close: c });
      }
    }
  } catch {}
  barCache.set(sym, out);
  await new Promise((r) => setTimeout(r, 120));
  return out;
}
const yfSym = (t: string, m: string) => (m === "US" ? encodeURIComponent(t) : `${encodeURIComponent(t)}.T`);
const BENCH = { JP: "%5EN225", US: "%5EGSPC" } as const;

/** 推薦日以降最初のバーの始値 → n本後 (無ければ最後) の終値 */
function ret(bars: Bar[], from: string, n: number) {
  const i = bars.findIndex((b) => b.date >= from);
  if (i < 0 || !(bars[i].open > 0)) return null;
  const matured = i + n < bars.length;
  const j = matured ? i + n : bars.length - 1;
  if (j <= i) return null;
  return { retPct: ((bars[j].close - bars[i].open) / bars[i].open) * 100, exitDate: bars[j].date, matured, days: j - i };
}

async function main() {
  const uid = (await getAuth().getUserByEmail(EMAIL)).uid;
  const snap = await db.collection("users").doc(uid).collection("dailyRecommendations").orderBy("date", "asc").get();
  console.log(`docs: ${snap.size}`);
  const n = EVAL_WINDOW[HORIZON];

  type Row = { date: string; ticker: string; name: string; market: string; score: number | null; retPct: number | null; benchPct: number | null; excessPct: number | null; matured: boolean; exitDate: string | null; days: number };
  const rows: Row[] = [];
  const ctrlRows: Row[] = [];
  const versions: Record<string, number> = {};
  const keysSeen = new Set<string>();

  for (const doc of snap.docs) {
    const d = doc.data() as Record<string, unknown>;
    versions[String(d.version)] = (versions[String(d.version)] ?? 0) + 1;
    Object.keys(d).forEach((k) => keysSeen.add(k));
    const date = (d.date as string) ?? doc.id;
    const horizons = (d.horizons ?? {}) as Record<string, { ticker: string; market?: string; name?: string; score?: number }[]>;
    const controls = (d.controls ?? {}) as Record<string, { ticker: string; market?: string; name?: string }[]>;
    const picks = horizons[HORIZON] ?? [];
    if (!picks.length) continue;
    const evalList = async (list: typeof picks, into: Row[]) => {
      for (const p of list) {
        const mkt = (p.market === "US" ? "US" : "JP") as "JP" | "US";
        const bars = await fetchBars(yfSym(p.ticker, mkt));
        const bench = await fetchBars(BENCH[mkt]);
        const r = ret(bars, date, n);
        const b = ret(bench, date, n);
        into.push({
          date, ticker: p.ticker, name: p.name ?? "", market: mkt, score: p.score ?? null,
          retPct: r ? +r.retPct.toFixed(2) : null,
          benchPct: b ? +b.retPct.toFixed(2) : null,
          excessPct: r && b ? +(r.retPct - b.retPct).toFixed(2) : null,
          matured: !!(r?.matured), exitDate: r?.exitDate ?? null, days: r?.days ?? 0,
        });
      }
    };
    await evalList(picks, rows);
    await evalList(controls[HORIZON] ?? [], ctrlRows);
    process.stdout.write(".");
  }
  console.log(`\nversions: ${JSON.stringify(versions)}  keys: ${[...keysSeen].join(",")}`);

  // ── 集計 ──
  const mean = (xs: number[]) => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : null);
  const tStat = (xs: number[]) => { const m = mean(xs); if (xs.length < 3 || m == null) return null; const sd = Math.sqrt(xs.reduce((s, v) => s + (v - m) ** 2, 0) / (xs.length - 1)); return sd > 0 ? m / (sd / Math.sqrt(xs.length)) : null; };
  const byDay = (rs: Row[], onlyMatured: boolean) => {
    const m = new Map<string, Row[]>();
    for (const r of rs) if (r.retPct != null && (!onlyMatured || r.matured)) (m.get(r.date) ?? m.set(r.date, []).get(r.date)!).push(r);
    return [...m.entries()].map(([date, list]) => ({ date, n: list.length, ret: mean(list.map((x) => x.retPct!))!, bench: mean(list.map((x) => x.benchPct!))!, excess: mean(list.map((x) => x.excessPct!))!, matured: list[0].matured }));
  };
  const report = (label: string, rs: Row[], onlyMatured: boolean) => {
    const v = rs.filter((r) => r.retPct != null && (!onlyMatured || r.matured));
    const days = byDay(rs, onlyMatured);
    const rets = v.map((r) => r.retPct!); const exs = v.map((r) => r.excessPct!);
    console.log(`\n[${label}] 銘柄 ${v.length} / 推薦日 ${days.length}`);
    if (!v.length) return;
    console.log(`  単純リターン: 平均 ${mean(rets)!.toFixed(2)}%  中央値 ${[...rets].sort((a, b) => a - b)[Math.floor(rets.length / 2)].toFixed(2)}%  上昇率 ${(100 * rets.filter((x) => x > 0).length / rets.length).toFixed(1)}%`);
    console.log(`  超過リターン(対指数): 平均 ${mean(exs)!.toFixed(2)}%  勝率 ${(100 * exs.filter((x) => x > 0).length / exs.length).toFixed(1)}%`);
    console.log(`  日次系列: 平均超過 ${mean(days.map((d) => d.excess))!.toFixed(2)}%  t=${tStat(days.map((d) => d.excess))?.toFixed(2)}  指数平均 ${mean(days.map((d) => d.bench))!.toFixed(2)}%`);
    console.log(`  +10%以上 ${rets.filter((x) => x >= 10).length}  -10%以下 ${rets.filter((x) => x <= -10).length}`);
  };
  report("おすすめ 満期済み", rows, true);
  report("おすすめ 満期前(途中経過)", rows.filter((r) => !r.matured), false);
  report("統制群 満期済み", ctrlRows, true);

  // 月別
  const months = new Map<string, Row[]>();
  for (const r of rows) if (r.retPct != null) (months.get(r.date.slice(0, 7)) ?? months.set(r.date.slice(0, 7), []).get(r.date.slice(0, 7))!).push(r);
  console.log("\n月別 (推薦月, 銘柄数, 平均リターン, 平均超過, 上昇率)");
  for (const [m, list] of [...months.entries()].sort()) {
    console.log(`  ${m}  ${String(list.length).padStart(3)}  ${mean(list.map((x) => x.retPct!))!.toFixed(2).padStart(7)}%  ${mean(list.map((x) => x.excessPct!))!.toFixed(2).padStart(7)}%  ${(100 * list.filter((x) => x.retPct! > 0).length / list.length).toFixed(0).padStart(3)}%`);
  }
  // 銘柄別 (登場回数つき)
  const byT = new Map<string, Row[]>();
  for (const r of rows) if (r.retPct != null) (byT.get(r.ticker) ?? byT.set(r.ticker, []).get(r.ticker)!).push(r);
  const tl = [...byT.entries()].map(([t, l]) => ({ t, name: l[0].name, n: l.length, ret: mean(l.map((x) => x.retPct!))!, ex: mean(l.map((x) => x.excessPct!))! }));
  console.log("\n登場回数 Top15");
  for (const x of tl.sort((a, b) => b.n - a.n).slice(0, 15)) console.log(`  ${x.t} ${x.name}  ${x.n}回  平均 ${x.ret.toFixed(1)}%  超過 ${x.ex.toFixed(1)}%`);
  console.log("\n最高/最低 (銘柄×日)");
  const sorted = rows.filter((r) => r.retPct != null).sort((a, b) => b.retPct! - a.retPct!);
  for (const r of [...sorted.slice(0, 8), ...sorted.slice(-8)]) console.log(`  ${r.date} ${r.ticker} ${r.name}  ${r.retPct}%  (指数 ${r.benchPct}%)  ${r.matured ? "満期" : `途中${r.days}日`}`);

  // ── 保有期間カーブ: 推薦日の寄り → k営業日後の終値 (k=5..60)、および 60日内の最大終値 (利確機会) ──
  // 推薦日ごとに「その日の全銘柄の平均」を取り、k ごとにデータが揃っている日だけで集計 (罠4: 日が1サンプル)
  const K = [5, 10, 20, 30, 40, 60];
  const dayDocs = new Map<string, { ticker: string; market: string }[]>();
  for (const doc of snap.docs) {
    const d = doc.data() as Record<string, unknown>;
    const date = (d.date as string) ?? doc.id;
    const list = ((d.horizons ?? {}) as Record<string, { ticker: string; market?: string }[]>)[HORIZON] ?? [];
    if (list.length) dayDocs.set(date, list.map((p) => ({ ticker: p.ticker, market: p.market === "US" ? "US" : "JP" })));
  }
  const curve: Record<number, { ret: number[]; ex: number[]; up: number[] }> = Object.fromEntries(K.map((k) => [k, { ret: [], ex: [], up: [] }]));
  const peak: { maxPct: number; hit10: boolean; hit5: boolean; endPct: number }[] = [];
  for (const [date, list] of dayDocs) {
    const per: Record<number, { r: number[]; b: number[] }> = Object.fromEntries(K.map((k) => [k, { r: [], b: [] }]));
    for (const p of list) {
      const bars = barCache.get(yfSym(p.ticker, p.market)) ?? [];
      const bench = barCache.get(BENCH[p.market as "JP" | "US"]) ?? [];
      const i = bars.findIndex((b) => b.date >= date);
      if (i < 0 || !(bars[i].open > 0)) continue;
      const bi = bench.findIndex((b) => b.date >= date);
      for (const k of K) {
        if (i + k < bars.length && bi + k < bench.length) {
          per[k].r.push((bars[i + k].close - bars[i].open) / bars[i].open * 100);
          per[k].b.push((bench[bi + k].close - bench[bi].open) / bench[bi].open * 100);
        }
      }
      if (i + 60 < bars.length) {
        const win = bars.slice(i + 1, i + 61);
        const maxPct = Math.max(...win.map((b) => (b.close - bars[i].open) / bars[i].open * 100));
        peak.push({ maxPct, hit10: maxPct >= 10, hit5: maxPct >= 5, endPct: (bars[i + 60].close - bars[i].open) / bars[i].open * 100 });
      }
    }
    for (const k of K) if (per[k].r.length) {
      const r = mean(per[k].r)!, b = mean(per[k].b)!;
      curve[k].ret.push(r); curve[k].ex.push(r - b); curve[k].up.push(per[k].r.filter((x) => x > 0).length / per[k].r.length);
    }
  }
  console.log("\n保有期間カーブ (推薦日単位の平均。k営業日後)  日数, 推薦日数, 平均リターン, 対指数超過, t(超過), 上昇銘柄割合");
  for (const k of K) {
    const c = curve[k]; if (!c.ret.length) continue;
    console.log(`  +${String(k).padStart(2)}日  ${String(c.ret.length).padStart(3)}日  ${mean(c.ret)!.toFixed(2).padStart(7)}%  ${mean(c.ex)!.toFixed(2).padStart(7)}%  t=${(tStat(c.ex) ?? 0).toFixed(2).padStart(6)}  ${(100 * mean(c.up)!).toFixed(0).padStart(3)}%`);
  }
  if (peak.length) {
    console.log(`\n60日内の利確機会 (銘柄単位 ${peak.length}件、60日データが揃う推薦のみ):`);
    console.log(`  途中で +5% 以上になった: ${(100 * peak.filter((p) => p.hit5).length / peak.length).toFixed(0)}%   +10% 以上: ${(100 * peak.filter((p) => p.hit10).length / peak.length).toFixed(0)}%   最大到達の中央値 ${[...peak.map((p) => p.maxPct)].sort((a, b) => a - b)[Math.floor(peak.length / 2)].toFixed(1)}%`);
    console.log(`  60日後に終値がプラス: ${(100 * peak.filter((p) => p.endPct > 0).length / peak.length).toFixed(0)}%   平均 ${mean(peak.map((p) => p.endPct))!.toFixed(2)}%`);
  }

  if (OUT) writeFileSync(OUT, JSON.stringify({ horizon: HORIZON, rows, ctrlRows }, null, 1));
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
