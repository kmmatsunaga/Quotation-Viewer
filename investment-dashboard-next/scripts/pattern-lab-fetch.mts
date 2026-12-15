/**
 * 🕯 パターン見本帳づくりの下ごしらえ: 日経225 の日足10年を手元に保存する (読み取りのみ)
 *
 *   npx tsx scripts/pattern-lab-fetch.mts <保存先フォルダ>
 *
 * 判定エンジン (chart-patterns.ts) を直すときに、同じデータで何度も試せるようにするため。
 */
import { writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { NIKKEI225 } from "../src/lib/nikkei225";

const dir = process.argv[2];
if (!dir) { console.error("保存先フォルダを指定してください"); process.exit(1); }
mkdirSync(dir, { recursive: true });
const H = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" };

let ok = 0, ng = 0;
for (const s of NIKKEI225) {
  const file = join(dir, `${s.ticker}.json`);
  if (existsSync(file)) { ok++; continue; }
  try {
    const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${s.ticker}.T?range=10y&interval=1d&includePrePost=false`, { headers: H });
    const r = (await res.json())?.chart?.result?.[0];
    const ts: number[] = r?.timestamp ?? [];
    const q = r?.indicators?.quote?.[0] ?? {};
    const seen = new Map<string, number[]>();
    for (let i = 0; i < ts.length; i++) {
      const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
      if (o == null || h == null || l == null || c == null) continue;
      const d = new Date(ts[i] * 1000).toISOString().slice(0, 10);
      seen.set(d, [o, h, l, c, q.volume?.[i] ?? 0].map((v) => Math.round(v * 100) / 100));
    }
    const rows = [...seen.entries()].map(([d, v]) => [d, ...v]);
    if (rows.length < 200) { ng++; console.log("short", s.ticker, rows.length); continue; }
    writeFileSync(file, JSON.stringify({ ticker: s.ticker, name: s.name, rows }));
    ok++;
  } catch (e) { ng++; console.log("fail", s.ticker, (e as Error).message); }
  await new Promise((r) => setTimeout(r, 120));
}
console.log(`done ok=${ok} ng=${ng}`);
