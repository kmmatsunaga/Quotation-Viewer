/**
 * 🕯 パターン判定の検証台 (読み取りのみ。BQ も Firestore も触らない)
 *
 *   npx tsx scripts/pattern-lab-fetch.mts <cache>          # 先に日経225の日足10年を保存
 *   npx tsx scripts/pattern-lab.mts stats <cache>          # 特徴量の分布と、マスごとの件数
 *   npx tsx scripts/pattern-lab.mts sheet <cache> <out> <axis> [patternId,...]
 *                                                          # マスごとの見本帳 (PNG) を作る
 *   npx tsx scripts/pattern-lab.mts latest <cache> <axis>  # 最新の足での振り分け
 *
 * 判定エンジン (src/lib/chart-patterns.ts) を直したら、必ずこれで
 * 「そのマスに入った銘柄が、チャートで見てその型に見えるか」を目で確かめる。
 * 数字のしきい値は分布 (stats) を見て決め、見本帳 (sheet) で確かめる、の順。
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import {
  PATTERNS, prepareSeries, detectAt, toWeeklyCandles, toMonthlyCandles,
  type Candle, type MAWindows, type DetectedPattern, type PreparedSeries,
} from "../src/lib/chart-patterns";

const AXES: Record<string, { w: MAWindows; conv: (c: Candle[]) => Candle[]; show: number }> = {
  short: { w: { s: 5, m: 10, l: 20 }, conv: (c) => c, show: 60 },
  daily: { w: { s: 5, m: 25, l: 75 }, conv: (c) => c, show: 250 },
  weekly: { w: { s: 13, m: 26, l: 52 }, conv: toWeeklyCandles, show: 156 },
  monthly: { w: { s: 12, m: 36, l: 60 }, conv: toMonthlyCandles, show: 120 },
};

const [cmd, cacheDir, a3, a4, a5] = process.argv.slice(2);
if (!cmd || !cacheDir) { console.error("usage: stats|sheet|latest <cache> ..."); process.exit(1); }

interface Loaded { ticker: string; name: string; daily: Candle[] }
function loadAll(): Loaded[] {
  return readdirSync(cacheDir).filter((f) => f.endsWith(".json")).map((f) => {
    const j = JSON.parse(readFileSync(join(cacheDir, f), "utf-8")) as { ticker: string; name: string; rows: [string, number, number, number, number, number][] };
    return { ticker: j.ticker, name: j.name, daily: j.rows.map((r) => ({ time: r[0], open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5] })) };
  });
}

// 再現できる乱数 (見本帳を作り直しても同じ銘柄・同じ日が出る)
let seed = 20261215;
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const q = (arr: number[], p: number) => { const s = [...arr].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

const all = loadAll();

if (cmd === "stats") {
  for (const [axis, A] of Object.entries(AXES)) {
    const zS: number[] = [], zM: number[] = [], zL: number[] = [], sp: number[] = [];
    const cell = new Map<string, number[]>(); // id → [A, B, C]
    let total = 0;
    for (const t of all) {
      const c = A.conv(t.daily);
      const P = prepareSeries(c, A.w);
      const step = axis === "monthly" ? 1 : axis === "weekly" ? 1 : 3;
      for (let i = A.w.l + 15; i < c.length; i += step) {
        const d = detectAt(P, i, axis);
        if (!d) continue;
        total++;
        const n = d.features.norm;
        zS.push(n.zS); zM.push(n.zM); zL.push(n.zL); sp.push(n.spreadZ);
        const k = cell.get(d.pattern.id) ?? [0, 0, 0];
        k[d.grade === "A" ? 0 : d.grade === "B" ? 1 : 2]++;
        cell.set(d.pattern.id, k);
      }
    }
    const row = (name: string, a: number[]) =>
      `${name.padEnd(8)} p05=${q(a, 0.05).toFixed(2)} p25=${q(a, 0.25).toFixed(2)} p50=${q(a, 0.5).toFixed(2)} p75=${q(a, 0.75).toFixed(2)} p95=${q(a, 0.95).toFixed(2)}  |z|<0.5: ${(a.filter((x) => Math.abs(x) < 0.5).length / a.length * 100).toFixed(0)}%`;
    console.log(`\n=== ${axis} (n=${total}) ===`);
    console.log(row("zS", zS)); console.log(row("zM", zM)); console.log(row("zL", zL)); console.log(row("spread", sp));
    console.log("マス            全体%   A%    B%    C%   (A+B が画面に出る見本)");
    for (const p of PATTERNS) {
      const k = cell.get(p.id) ?? [0, 0, 0];
      const n = k[0] + k[1] + k[2];
      console.log(`${p.id.padEnd(10)} ${p.label.padEnd(12, "　")} ${(n / total * 100).toFixed(1).padStart(5)}  ${(k[0] / Math.max(1, n) * 100).toFixed(0).padStart(3)}  ${(k[1] / Math.max(1, n) * 100).toFixed(0).padStart(4)}  ${(k[2] / Math.max(1, n) * 100).toFixed(0).padStart(4)}`);
    }
  }
}

if (cmd === "latest") {
  const axis = a3 ?? "daily";
  const A = AXES[axis];
  const by = new Map<string, string[]>();
  for (const t of all) {
    const c = A.conv(t.daily);
    const d = detectAt(prepareSeries(c, A.w), c.length - 1, axis);
    if (!d) continue;
    const arr = by.get(d.pattern.id) ?? [];
    arr.push(`${t.ticker}${d.grade}${d.confidence}`);
    by.set(d.pattern.id, arr);
  }
  for (const p of PATTERNS) {
    const arr = (by.get(p.id) ?? []).sort((x, y) => Number(y.slice(5)) - Number(x.slice(5)));
    const ab = arr.filter((x) => x[4] !== "C").length;
    console.log(`${p.id.padEnd(9)} ${p.label.padEnd(11, "　")} 全${String(arr.length).padStart(3)} 見本${String(ab).padStart(3)} : ${arr.slice(0, 14).join(" ")}`);
  }
}

if (cmd === "sheet") {
  const outDir = a3, axis = a4 ?? "daily";
  const only = a5 ? new Set(a5.split(",")) : null;
  if (!outDir) { console.error("out dir required"); process.exit(1); }
  mkdirSync(outDir, { recursive: true });
  const A = AXES[axis];
  // 全銘柄・全日から、マスごと・等級ごとに候補を集める (同じ銘柄の連日は1つに間引く)
  type Hit = { t: Loaded; c: Candle[]; P: PreparedSeries; i: number; d: DetectedPattern };
  const pool = new Map<string, Hit[]>();
  for (const t of all) {
    const c = A.conv(t.daily);
    const P = prepareSeries(c, A.w);
    let lastKey = "", lastI = -99;
    for (let i = A.w.l + 15; i < c.length; i++) {
      const d = detectAt(P, i, axis);
      if (!d) continue;
      const key = `${d.pattern.id}|${d.grade}`;
      if (key === lastKey && i - lastI < A.w.m) continue;
      lastKey = key; lastI = i;
      const arr = pool.get(key) ?? [];
      arr.push({ t, c, P, i, d });
      pool.set(key, arr);
    }
  }
  const pick = (key: string, n: number): Hit[] => {
    const arr = [...(pool.get(key) ?? [])];
    const out: Hit[] = [];
    while (out.length < n && arr.length > 0) out.push(arr.splice(Math.floor(rand() * arr.length), 1)[0]);
    return out;
  };
  const CW = 300, CH = 170, COLS = 4;
  for (const p of PATTERNS) {
    if (only && !only.has(p.id)) continue;
    const hits = [...pick(`${p.id}|A`, 6), ...pick(`${p.id}|B`, 1), ...pick(`${p.id}|C`, 1)];
    if (hits.length === 0) { console.log(p.id, "該当なし"); continue; }
    const rows = Math.ceil(hits.length / COLS);
    let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${CW * COLS}" height="${CH * rows + 26}" font-family="sans-serif"><rect width="100%" height="100%" fill="#0b1020"/>`;
    svg += `<text x="6" y="18" fill="#fff" font-size="14">${p.id} ${p.label} [${axis}] A=${(pool.get(`${p.id}|A`) ?? []).length} B=${(pool.get(`${p.id}|B`) ?? []).length} C=${(pool.get(`${p.id}|C`) ?? []).length}</text>`;
    hits.forEach((h, k) => {
      const x0 = (k % COLS) * CW, y0 = Math.floor(k / COLS) * CH + 26;
      const from = Math.max(0, h.i - A.show + 1);
      const cl = h.P.closes.slice(from, h.i + 1);
      const series = [h.P.maL.slice(from, h.i + 1), h.P.maM.slice(from, h.i + 1), h.P.maS.slice(from, h.i + 1)];
      const vals = [...cl, ...series.flat().filter((v): v is number => v != null)];
      const lo = Math.min(...vals), hi = Math.max(...vals);
      const X = (j: number) => x0 + 6 + (j / Math.max(1, cl.length - 1)) * (CW - 12);
      const Y = (v: number) => y0 + 20 + (1 - (v - lo) / (hi - lo || 1)) * (CH - 28);
      const path = (a: (number | null)[]) => a.map((v, j) => (v == null ? "" : `${j === 0 || a[j - 1] == null ? "M" : "L"}${X(j).toFixed(1)},${Y(v).toFixed(1)}`)).join("");
      svg += `<rect x="${x0 + 1}" y="${y0 + 1}" width="${CW - 2}" height="${CH - 2}" fill="none" stroke="${h.d.grade === "A" ? "#2dd4bf" : h.d.grade === "B" ? "#fbbf24" : "#f87171"}"/>`;
      svg += `<path d="${path(cl)}" fill="none" stroke="#e5e7eb" stroke-width="1"/>`;
      ["#4ade80", "#a78bfa", "#facc15"].forEach((col, m) => { svg += `<path d="${path(series[m])}" fill="none" stroke="${col}" stroke-width="1.2"/>`; });
      svg += `<text x="${x0 + 6}" y="${y0 + 14}" fill="#cbd5e1" font-size="11">${h.t.ticker} ${String(h.c[h.i].time).slice(0, 10)} ${h.d.grade}${h.d.confidence}</text>`;
    });
    svg += "</svg>";
    const file = join(outDir, `${axis}_${p.id}.png`);
    await sharp(Buffer.from(svg)).png().toFile(file);
    writeFileSync(join(outDir, `${axis}_${p.id}.txt`), hits.map((h) => `${h.t.ticker} ${h.c[h.i].time} ${h.d.grade}${h.d.confidence}\n` + h.d.checks.map((c) => `   ${c.ok === "yes" ? "○" : c.ok === "partly" ? "△" : "×"}${c.must ? "*" : " "} ${c.label}`).join("\n")).join("\n"));
    console.log("wrote", file);
  }
}

if (cmd === "why") {
  // npx tsx scripts/pattern-lab.mts why <cache> <axis> <ticker,ticker,...>  — なぜそのマス・その等級かを条件ごとに表示
  const axis = a3 ?? "daily";
  const A = AXES[axis];
  for (const tk of (a4 ?? "").split(",")) {
    const t = all.find((x) => x.ticker === tk);
    if (!t) continue;
    const c = A.conv(t.daily);
    const d = detectAt(prepareSeries(c, A.w), c.length - 1, axis);
    if (!d) { console.log(tk, "判定不能"); continue; }
    const n = d.features.norm;
    console.log(`\n${tk} ${t.name} → ${d.pattern.label} ${d.grade}${d.confidence}  zS=${n.zS.toFixed(2)} zM=${n.zM.toFixed(2)} zL=${n.zL.toFixed(2)} ageSM=${n.relSM > 0 ? "+" : "-"}${n.ageSM}(前${n.prevAgeSM}) ageML=${n.relML > 0 ? "+" : "-"}${n.ageML} spread=${n.spreadZ.toFixed(2)} σ=${n.sigmaPct}%`);
    for (const k of d.checks) console.log(`   ${k.ok === "yes" ? "○" : k.ok === "partly" ? "△" : "×"}${k.must ? "*" : " "} ${k.label}`);
  }
}
