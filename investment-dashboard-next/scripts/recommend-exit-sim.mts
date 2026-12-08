/**
 * 🌟 おすすめの「経路ベース」答え合わせ (ローカル実行、読み取りのみ)
 *
 *   npx tsx scripts/recommend-exit-sim.mts [--horizon mid] [--dedupe]
 *
 * 推薦日の寄りで買い、「+TP% 利確 / −SL% 撤退 / Z 営業日で終了」の出口ルールを機械的に当てる。
 * 同じルールを統制群 (同じ関門・ランダム選抜) にも当て、差 (edge) を推薦日単位で検定する。
 *
 * 自分を騙さないための決め事:
 *  ・同じ日に利確と撤退の両方に触れたら「撤退が先」(日足では順序が分からないので不利な側)
 *  ・寄りが水準を飛び越えたら寄り値で約定 (ギャップは水準どおりに売れない)
 *  ・Z 日分の足が揃わない推薦日は対象外 (先に利確できた分だけ数える偏りを防ぐ)
 *  ・統計単位は推薦日。連日の推薦は窓が重なるので Newey-West (lag=Z) で t を補正
 *  ・組み合わせを総当たりするので、前半 (学習) で選び後半 (検証) で確かめる
 *  ・--dedupe: 同じ銘柄を保有中は買い増さない (連日同じ銘柄が出るため、現実の売買に近い)
 *  ・売買コストは入れていない (往復 0.1〜0.2% 程度を頭の中で引く)
 */
import { readFileSync, writeFileSync } from "fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";

const args = process.argv.slice(2);
const argOf = (k: string, d: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const HORIZON = argOf("--horizon", "mid");
const EMAIL = argOf("--email", "make.some.noise6984@gmail.com");
const DEDUPE = args.includes("--dedupe");
const SPLIT = argOf("--split", "2026-10-01"); // これより前 = 学習、以後 = 検証
const OUT = argOf("--out", "");

let raw = readFileSync("./.env.local", "utf-8").match(/FIREBASE_SERVICE_ACCOUNT_KEY=(.+)/)![1].trim();
if ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"'))) raw = raw.slice(1, -1);
initializeApp({ credential: cert(JSON.parse(raw)) });
const db = getFirestore();

interface Bar { date: string; open: number; high: number; low: number; close: number }
const YF_HEADERS = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" };
const barCache = new Map<string, Bar[]>();
async function fetchBars(sym: string): Promise<Bar[]> {
  if (barCache.has(sym)) return barCache.get(sym)!;
  const out: Bar[] = [];
  try {
    const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${sym}?range=2y&interval=1d`, { headers: YF_HEADERS });
    if (res.ok) {
      const r = (await res.json())?.chart?.result?.[0];
      const ts: number[] = r?.timestamp ?? [];
      const q = r?.indicators?.quote?.[0];
      const off: number = r?.meta?.gmtoffset ?? 0;
      for (let i = 0; i < ts.length; i++) {
        const o = q?.open?.[i], h = q?.high?.[i], l = q?.low?.[i], c = q?.close?.[i];
        if ([o, h, l, c].some((v) => typeof v !== "number")) continue;
        out.push({ date: new Date((ts[i] + off) * 1000).toISOString().slice(0, 10), open: o, high: h, low: l, close: c });
      }
    }
  } catch {}
  barCache.set(sym, out);
  await new Promise((r) => setTimeout(r, 100));
  return out;
}
const yfSym = (t: string, m: string) => (m === "US" ? encodeURIComponent(t) : `${encodeURIComponent(t)}.T`);

interface Rule { tp: number | null; sl: number | null; z: number }
interface Trade { retPct: number; days: number; reason: "tp" | "sl" | "time"; exitIdx: number }

/** 出口ルールを日足に当てる。Z 日分の足が無ければ null (対象外) */
function simulate(bars: Bar[], from: string, rule: Rule): Trade | null {
  const i = bars.findIndex((b) => b.date >= from);
  if (i < 0 || !(bars[i].open > 0) || i + rule.z >= bars.length) return null;
  const entry = bars[i].open;
  const tpPx = rule.tp != null ? entry * (1 + rule.tp / 100) : Infinity;
  const slPx = rule.sl != null ? entry * (1 - rule.sl / 100) : -Infinity;
  const done = (px: number, d: number, reason: Trade["reason"]): Trade => ({ retPct: (px - entry) / entry * 100, days: d - i, reason, exitIdx: d });
  for (let d = i; d <= i + rule.z; d++) {
    const b = bars[d];
    if (d > i) {
      if (b.open <= slPx) return done(b.open, d, "sl"); // ギャップダウン: 寄りで撤退
      if (b.open >= tpPx) return done(b.open, d, "tp"); // ギャップアップ: 寄りで利確
    }
    if (b.low <= slPx) return done(slPx, d, "sl");      // 両方触れたら撤退が先
    if (b.high >= tpPx) return done(tpPx, d, "tp");
  }
  return done(bars[i + rule.z].close, i + rule.z, "time");
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : NaN);
/** Newey-West (Bartlett) で自己相関を補正した平均の t 値 */
function nwT(xs: number[], lag: number): number {
  const n = xs.length; if (n < 5) return NaN;
  const m = mean(xs); const e = xs.map((x) => x - m);
  let v = e.reduce((s, x) => s + x * x, 0) / n;
  const L = Math.min(lag, n - 2);
  for (let k = 1; k <= L; k++) {
    let g = 0; for (let t = k; t < n; t++) g += e[t] * e[t - k];
    v += 2 * (1 - k / (L + 1)) * (g / n);
  }
  return v > 0 ? m / Math.sqrt(v / n) : NaN;
}

async function main() {
  const uid = (await getAuth().getUserByEmail(EMAIL)).uid;
  const snap = await db.collection("users").doc(uid).collection("dailyRecommendations").orderBy("date", "asc").get();
  type P = { ticker: string; market: string };
  const days: { date: string; picks: P[]; ctrls: P[] }[] = [];
  for (const doc of snap.docs) {
    const d = doc.data() as Record<string, unknown>;
    const norm = (l: { ticker: string; market?: string }[] | undefined): P[] => (l ?? []).map((p) => ({ ticker: p.ticker, market: p.market === "US" ? "US" : "JP" }));
    const picks = norm(((d.horizons ?? {}) as Record<string, P[]>)[HORIZON]);
    const ctrls = norm(((d.controls ?? {}) as Record<string, P[]>)[HORIZON]);
    if (picks.length && ctrls.length) days.push({ date: (d.date as string) ?? doc.id, picks, ctrls });
  }
  const syms = new Set<string>();
  for (const d of days) for (const p of [...d.picks, ...d.ctrls]) syms.add(yfSym(p.ticker, p.market));
  console.log(`horizon=${HORIZON} 推薦日=${days.length} 銘柄=${syms.size} dedupe=${DEDUPE} — 日足を取得中...`);
  for (const s of syms) await fetchBars(s);

  /** 1 ルールを全推薦日に当てる → 推薦日ごとの (おすすめ平均, 統制群平均) */
  const run = (rule: Rule) => {
    const rows: { date: string; pick: number; ctrl: number; n: number }[] = [];
    const reasons = { tp: 0, sl: 0, time: 0 }; let heldDays = 0, trades = 0; const pickRets: number[] = [];
    const openUntil: Record<"p" | "c", Map<string, number>> = { p: new Map(), c: new Map() };
    for (const d of days) {
      const side = (list: P[], key: "p" | "c") => {
        const rs: number[] = [];
        for (const p of list) {
          const sym = yfSym(p.ticker, p.market); const bars = barCache.get(sym) ?? [];
          if (DEDUPE) {
            const i = bars.findIndex((b) => b.date >= d.date);
            if (i >= 0 && (openUntil[key].get(sym) ?? -1) >= i) continue; // 保有中は買い増さない
          }
          const t = simulate(bars, d.date, rule);
          if (!t) continue;
          if (DEDUPE) openUntil[key].set(sym, t.exitIdx);
          rs.push(t.retPct);
          if (key === "p") { reasons[t.reason]++; heldDays += t.days; trades++; pickRets.push(t.retPct); }
        }
        return rs;
      };
      const pr = side(d.picks, "p"), cr = side(d.ctrls, "c");
      if (pr.length && cr.length) rows.push({ date: d.date, pick: mean(pr), ctrl: mean(cr), n: pr.length });
    }
    const stat = (rs: typeof rows) => ({
      n: rs.length, pick: mean(rs.map((r) => r.pick)), ctrl: mean(rs.map((r) => r.ctrl)),
      edge: mean(rs.map((r) => r.pick - r.ctrl)), tEdge: nwT(rs.map((r) => r.pick - r.ctrl), rule.z), tPick: nwT(rs.map((r) => r.pick), rule.z),
    });
    return {
      rule, all: stat(rows), train: stat(rows.filter((r) => r.date < SPLIT)), test: stat(rows.filter((r) => r.date >= SPLIT)),
      trades, win: pickRets.filter((x) => x > 0).length / (pickRets.length || 1), avgDays: heldDays / (trades || 1),
      tpRate: reasons.tp / (trades || 1), slRate: reasons.sl / (trades || 1),
    };
  };

  const TPS = [5, 8, 10, 15, 20, null], SLS = [5, 8, 10, 15, null], ZS = [10, 20, 40];
  const results = [];
  for (const z of ZS) for (const tp of TPS) for (const sl of SLS) results.push(run({ tp, sl, z }));

  const f = (v: number, w = 6) => (isFinite(v) ? v.toFixed(2) : "  -").padStart(w);
  const label = (r: Rule) => `TP${r.tp ?? "なし"}/SL${r.sl ?? "なし"}/Z${r.z}`.padEnd(18);
  const line = (x: (typeof results)[number]) =>
    `  ${label(x.rule)} 日${String(x.all.n).padStart(3)} 取引${String(x.trades).padStart(4)}  おすすめ${f(x.all.pick)}% (t${f(x.all.tPick, 5)})  統制${f(x.all.ctrl)}%  差${f(x.all.edge)}% (t${f(x.all.tEdge, 5)})  勝率${(x.win * 100).toFixed(0).padStart(3)}%  利確${(x.tpRate * 100).toFixed(0).padStart(3)}% 撤退${(x.slRate * 100).toFixed(0).padStart(3)}%  平均${x.avgDays.toFixed(1)}日  | 学習 ${f(x.train.pick)}/${f(x.train.edge)}  検証 ${f(x.test.pick)}/${f(x.test.edge)}`;

  console.log("\n■ 基準 (出口なし、Z 日後に売るだけ)");
  for (const z of ZS) console.log(line(results.find((x) => x.rule.z === z && x.rule.tp == null && x.rule.sl == null)!));
  console.log("\n■ おすすめの平均リターン 上位10 (全期間)");
  for (const x of [...results].sort((a, b) => b.all.pick - a.all.pick).slice(0, 10)) console.log(line(x));
  console.log("\n■ 統制群との差 上位10 (全期間)");
  for (const x of [...results].sort((a, b) => b.all.edge - a.all.edge).slice(0, 10)) console.log(line(x));
  console.log(`\n■ 学習 (〜${SPLIT}) で平均リターン上位5 を選び、検証 (${SPLIT}〜) でどうなったか`);
  for (const x of [...results].filter((x) => x.train.n >= 10 && x.test.n >= 10).sort((a, b) => b.train.pick - a.train.pick).slice(0, 5)) console.log(line(x));
  const pos = results.filter((x) => x.all.pick > 0).length, posEdge = results.filter((x) => x.all.edge > 0).length;
  const sig = results.filter((x) => x.all.edge > 0 && x.all.tEdge >= 2).length;
  console.log(`\n全 ${results.length} ルール中: おすすめ平均がプラス ${pos} / 統制群に勝ち ${posEdge} / 有意に勝ち (t>=2) ${sig} / 検証期間でおすすめ平均プラス ${results.filter((x) => x.test.pick > 0).length}`);
  if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 1));
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
