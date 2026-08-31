/**
 * 🔬 H04-H09: 投資部門別売買状況の検定 (2026-08-13 事前宣言ぶん)
 *
 *   npx tsx scripts/verify-investor-flows.mts
 *
 * 宣言: scripts/hypotheses/predeclare-supply-demand-2026-08.md
 * データ: cavka.investor_flows (プライム / 旧東証一部、週次、2014-12〜)
 *
 * 統計の作法:
 *  - カレンダータイム法 (仮説ラボv2と同じ思想): シグナルの影響下にある週と
 *    そうでない週の【週次日経リターン】の差。週次リターンは重ならないので
 *    素の t がそのまま使える。
 *  - 【公表ラグ】JPXは週Wのデータを翌週木曜に公表する。翌営業日 (金曜) から
 *    建てられるとして、効果は【W+2週目以降】に数える。先読みしない。
 *  - 判定 (宣言どおり): 予測方向 かつ |t| >= 2.5。6本同時なので偶然の1本に注意。
 */

import { BigQuery } from "@google-cloud/bigquery";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

// ── 1. 週次の部門別差引き (プライム) ──
const [fRows] = await bq.query(`
  SELECT FORMAT_DATE('%Y-%m-%d', weekEnd) AS w, category, balance
  FROM \`${P}.investor_flows\`
  WHERE section = 'tokyo_nagoya'  -- 二市場計: 市場再編をまたいで唯一連続する系列 (599週)
    AND category IN ('foreigners','individuals','business_cos','trust_banks')
  ORDER BY weekEnd
`);
const flowByCat = new Map<string, Map<string, number>>();
for (const r of fRows as { w: string; category: string; balance: number }[]) {
  if (!flowByCat.has(r.category)) flowByCat.set(r.category, new Map());
  flowByCat.get(r.category)!.set(r.w, Number(r.balance));
}
const weeks = [...new Set((fRows as { w: string }[]).map((r) => r.w))].sort();
console.log(`🔬 H04-H09 検定  週次データ ${weeks.length}週 (${weeks[0]} 〜 ${weeks[weeks.length - 1]})`);

// ── 2. 日経の週次リターン (flowの週割りに合わせて日次を複利合成) ──
// daily_features は2021-11以降しか無く、flows の11年を活かせないので
// 日経は Yahoo (^N225, range=max) から取る。
const yj = await (await fetch(
  "https://query1.finance.yahoo.com/v8/finance/chart/%5EN225?range=15y&interval=1d",
  { headers: { "User-Agent": "Mozilla/5.0" } },
)).json();
const yr = yj?.chart?.result?.[0];
const yts: number[] = yr?.timestamp ?? [];
const ycl: (number | null)[] = yr?.indicators?.quote?.[0]?.close ?? [];
const daily: { d: string; chg: number }[] = [];
let prevClose: number | null = null;
for (let i = 0; i < yts.length; i++) {
  const c = ycl[i];
  if (typeof c !== "number" || !isFinite(c)) continue;
  const d = new Date(yts[i] * 1000 + 9 * 3600 * 1000).toISOString().slice(0, 10);
  if (prevClose != null && prevClose > 0) daily.push({ d, chg: (c / prevClose - 1) * 100 });
  prevClose = c;
}
console.log(`  日経の日次 ${daily.length}日 (${daily[0]?.d}〜)`);

const weekRet = new Map<string, number>();       // weekEnd → その週のリターン%
const monthEndRet: { d: string; chg: number; isMonthEnd: boolean }[] = [];
{
  let wi = 0;
  let acc = 1;
  for (let i = 0; i < daily.length; i++) {
    const { d, chg } = daily[i];
    // H09用: 月末最終営業日
    const nextD = daily[i + 1]?.d;
    monthEndRet.push({ d, chg, isMonthEnd: !nextD || nextD.slice(0, 7) !== d.slice(0, 7) });
    // 週割り: 現在の週の weekEnd 以下の日を積む
    while (wi < weeks.length && d > weeks[wi]) {
      wi++; acc = 1;
    }
    if (wi >= weeks.length) break;
    const prevWeekEnd = wi > 0 ? weeks[wi - 1] : "0000";
    if (d > prevWeekEnd && d <= weeks[wi]) {
      acc *= 1 + chg / 100;
      if (d === weeks[wi] || (daily[i + 1] && daily[i + 1].d > weeks[wi])) {
        weekRet.set(weeks[wi], (acc - 1) * 100);
      }
    }
  }
}
const usableWeeks = weeks.filter((w) => weekRet.has(w));
console.log(`  週次リターンを構成できた週: ${usableWeeks.length}\n`);

// ── 3. 検定機構 ──
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const tOf = (a: number[], b: number[]): number => {
  // Welch の2標本t (active週 vs inactive週)
  if (a.length < 8 || b.length < 8) return 0;
  const ma = mean(a), mb = mean(b);
  const va = a.reduce((s, x) => s + (x - ma) ** 2, 0) / (a.length - 1);
  const vb = b.reduce((s, x) => s + (x - mb) ** 2, 0) / (b.length - 1);
  const se = Math.sqrt(va / a.length + vb / b.length);
  return se === 0 ? 0 : (ma - mb) / se;
};

interface Hyp {
  id: string; label: string; expect: "up" | "down";
  horizonWeeks: number;
  /** 週インデックス w にシグナルが立つか (その週までのデータのみ使用可) */
  signal: (wIdx: number) => boolean;
}

const bal = (cat: string, w: string) => flowByCat.get(cat)?.get(w) ?? null;
const idxWeeks = usableWeeks;
const balAt = (cat: string, i: number) => (i >= 0 && i < idxWeeks.length ? bal(cat, idxWeeks[i]) : null);
const ma4 = (cat: string, i: number): number | null => {
  const vals = [0, 1, 2, 3].map((k) => balAt(cat, i - k));
  if (vals.some((v) => v == null)) return null;
  return mean(vals as number[]);
};
/** 過去52週内での分位 (その週までのデータのみ = 先読みなし) */
const trailingPctl = (cat: string, i: number): number | null => {
  const v = balAt(cat, i);
  if (v == null || i < 30) return null;
  const hist: number[] = [];
  for (let k = 1; k <= 52; k++) { const h = balAt(cat, i - k); if (h != null) hist.push(h); }
  if (hist.length < 30) return null;
  return hist.filter((h) => h < v).length / hist.length;
};

const HYPS: Hyp[] = [
  {
    id: "H04", label: "外国人が4週連続買い越し → 続く4週", expect: "up", horizonWeeks: 4,
    signal: (i) => [0, 1, 2, 3].every((k) => (balAt("foreigners", i - k) ?? -1) > 0),
  },
  {
    id: "H05", label: "外国人の買い越し転換 (4週MAが負→正) → 続く8週", expect: "up", horizonWeeks: 8,
    signal: (i) => {
      const now = ma4("foreigners", i), prev = ma4("foreigners", i - 1);
      return now != null && prev != null && prev <= 0 && now > 0;
    },
  },
  {
    id: "H06", label: "個人の大幅買い越し (過去1年の上位10%) → 翌週", expect: "up", horizonWeeks: 1,
    signal: (i) => (trailingPctl("individuals", i) ?? 0) >= 0.9,
  },
  {
    id: "H07", label: "事業法人の買い越し高水準 (上位25%) → 続く4週", expect: "up", horizonWeeks: 4,
    signal: (i) => (trailingPctl("business_cos", i) ?? 0) >= 0.75,
  },
  {
    id: "H08", label: "信託銀行の大幅買い越し (上位10%) → 翌月(4週)", expect: "up", horizonWeeks: 4,
    signal: (i) => (trailingPctl("trust_banks", i) ?? 0) >= 0.9,
  },
];

console.log(`  公表ラグ: シグナル週Wの効果は W+2 週目から数える (JPXの翌週木曜公表のため)\n`);

const results: { id: string; pass: boolean }[] = [];
for (const h of HYPS) {
  // カレンダータイム: 各週が「有効なシグナルの影響下」かを塗る
  const active = new Array(idxWeeks.length).fill(false);
  let signals = 0;
  for (let i = 0; i < idxWeeks.length; i++) {
    if (!h.signal(i)) continue;
    signals++;
    for (let k = 2; k < 2 + h.horizonWeeks; k++) {
      if (i + k < idxWeeks.length) active[i + k] = true;
    }
  }
  const a: number[] = [], b: number[] = [];
  for (let i = 0; i < idxWeeks.length; i++) {
    const r = weekRet.get(idxWeeks[i]);
    if (r == null) continue;
    (active[i] ? a : b).push(r);
  }
  const t = tOf(a, b);
  const diff = mean(a) - mean(b);
  const dirOk = h.expect === "up" ? diff > 0 : diff < 0;
  const pass = dirOk && Math.abs(t) >= 2.5;
  results.push({ id: h.id, pass });
  console.log(`  ${h.id} ${h.label}`);
  console.log(`     シグナル${signals}回 / 影響下${a.length}週 vs 平常${b.length}週`);
  console.log(`     影響下の週次日経 ${(mean(a) >= 0 ? "+" : "") + mean(a).toFixed(3)}% / 平常 ${(mean(b) >= 0 ? "+" : "") + mean(b).toFixed(3)}% → 差 ${(diff >= 0 ? "+" : "") + diff.toFixed(3)}%  t=${t.toFixed(2)}  ${pass ? "✅採用" : "—"}\n`);
}

// ── H09: 月末最終営業日 (flowデータ不要のカレンダー効果) ──
{
  const a = monthEndRet.filter((x) => x.isMonthEnd).map((x) => x.chg);
  const b = monthEndRet.filter((x) => !x.isMonthEnd).map((x) => x.chg);
  const t = tOf(a, b);
  const diff = mean(a) - mean(b);
  const pass = diff > 0 && Math.abs(t) >= 2.5;
  results.push({ id: "H09", pass });
  console.log(`  H09 月末最終営業日の日経 → 優位`);
  console.log(`     月末${a.length}日 平均 ${(mean(a) >= 0 ? "+" : "") + mean(a).toFixed(3)}% / それ以外 ${(mean(b) >= 0 ? "+" : "") + mean(b).toFixed(3)}% → 差 ${(diff >= 0 ? "+" : "") + diff.toFixed(3)}%  t=${t.toFixed(2)}  ${pass ? "✅採用" : "—"}\n`);
}

const passed = results.filter((r) => r.pass);
console.log(`📊 まとめ: ${results.length}本中 採用 ${passed.length}本 ${passed.length ? "(" + passed.map((p) => p.id).join(", ") + ")" : ""}`);
console.log(`   偶然で採用されうる期待本数: ${(results.length * 0.0124).toFixed(2)}本`);
console.log(`   ※ 採用が出ても宣言どおり、ウォークフォワード台帳登録 → 新データ確認まで実戦投入しない\n`);
