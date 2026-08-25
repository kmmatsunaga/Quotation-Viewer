/**
 * 🔬 G-3: 朝の急落・下げ止まり確認からの反発 (事前宣言どおりの検定)
 *
 *   npx tsx scripts/verify-morning-bounce.mts [maxTickers]
 *
 * 宣言: scripts/hypotheses/predeclare-morning-bounce-2026-08-19.md (凍結済み)
 * ルール・出口・コスト・判定はすべて宣言ファイルの通り。ここで変えない。
 */

import { BigQuery } from "@google-cloud/bigquery";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

const MAX_TICKERS = Number(process.argv[2] ?? 400);
const PLUNGE_PCT = -5;
const CONFIRM_BOUNCE = 1.0;     // 最安値から+1.0%で「下げ止まり確認」
const COST_PCT = 0.15;          // 往復コスト
const CONCURRENCY = 8;
const YF = { "User-Agent": "Mozilla/5.0" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Bar { hhmm: string; close: number; low: number }
interface Day { date: string; bars: Bar[] }

async function fetch5m(ticker: string): Promise<Day[] | null> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}.T?range=60d&interval=5m`;
  for (let a = 0; a < 3; a++) {
    try {
      const res = await fetch(url, { headers: YF });
      if (res.status === 429) { await sleep(1200 * (a + 1)); continue; }
      if (!res.ok) return null;
      const j = await res.json();
      const r = j?.chart?.result?.[0];
      const ts: number[] = r?.timestamp ?? [];
      const q = r?.indicators?.quote?.[0];
      if (!ts.length || !q) return null;
      const byDay = new Map<string, Day>();
      for (let i = 0; i < ts.length; i++) {
        const c = q.close?.[i], lo = q.low?.[i];
        if (typeof c !== "number" || !isFinite(c)) continue;
        const d = new Date(ts[i] * 1000 + 9 * 3600 * 1000);
        const dateStr = d.toISOString().slice(0, 10);
        const hhmm = d.toISOString().slice(11, 16);
        let e = byDay.get(dateStr);
        if (!e) { e = { date: dateStr, bars: [] }; byDay.set(dateStr, e); }
        e.bars.push({ hhmm, close: c, low: typeof lo === "number" && isFinite(lo) ? lo : c });
      }
      return [...byDay.values()].filter((d) => d.bars.length >= 30);
    } catch { if (a === 2) return null; }
  }
  return null;
}

interface Trade {
  d: string; ticker: string;
  entryTime: string; exit: "stop" | "time"; grossPct: number; netPct: number;
  net1130Pct: number | null;   // 参考: 11:30退出版
}
const trades: Trade[] = [];

// ── 対象銘柄 ──
const [uRows] = await bq.query(`
  SELECT ticker FROM \`${BQ_PROJECT}.cavka.daily_features\`
  WHERE date >= DATE_SUB(CURRENT_DATE('Asia/Tokyo'), INTERVAL 90 DAY) AND close >= 100
  GROUP BY ticker
  HAVING APPROX_QUANTILES(turnover,100)[OFFSET(50)] >= 5e8
  ORDER BY APPROX_QUANTILES(turnover,100)[OFFSET(50)] DESC
  LIMIT ${MAX_TICKERS}
`);
const tickers = (uRows as { ticker: string }[]).map((r) => r.ticker);
console.log(`🔬 G-3 下げ止まり確認からの反発  対象 ${tickers.length}銘柄 (代金中央値5億以上)`);
console.log(`   確認 = 10:00までに最安値から+${CONFIRM_BOUNCE}% / 入り = 確認の次のバー終値`);
console.log(`   出口 = 朝安値割れ or 10:30終値 / コスト往復${COST_PCT}%\n`);

let done = 0;
for (let i = 0; i < tickers.length; i += CONCURRENCY) {
  const chunk = tickers.slice(i, i + CONCURRENCY);
  const results = await Promise.all(chunk.map(fetch5m));
  for (let ci = 0; ci < results.length; ci++) {
    const days = results[ci];
    if (!days) continue;
    const ticker = chunk[ci];
    for (let k = 1; k < days.length; k++) {
      const prev = days[k - 1], day = days[k];
      const prevClose = prev.bars[prev.bars.length - 1]?.close;
      if (!prevClose) continue;

      // 9:30時点の判定
      let p930: number | null = null;
      for (const b of day.bars) { if (b.hhmm <= "09:30") p930 = b.close; else break; }
      if (!p930) continue;
      const gap930 = (p930 / prevClose - 1) * 100;
      if (gap930 > PLUNGE_PCT || gap930 < -35) continue;

      // 下げ止まり確認 → エントリー → 出口 (バーを時系列に1回走査)
      let runLow = Infinity;
      let signalIdx = -1;
      for (let x = 0; x < day.bars.length; x++) {
        const b = day.bars[x];
        if (b.hhmm > "10:00") break;
        runLow = Math.min(runLow, b.low);
        if (b.hhmm >= "09:35" && b.close >= runLow * (1 + CONFIRM_BOUNCE / 100)) { signalIdx = x; break; }
      }
      if (signalIdx < 0 || signalIdx + 1 >= day.bars.length) continue;

      const entryBar = day.bars[signalIdx + 1];
      if (entryBar.hhmm > "10:05") continue;              // 確認が遅すぎた事例は捨てる
      const entry = entryBar.close;
      const stopLevel = runLow;                            // エントリー時点までの朝の最安値

      let exit: Trade["exit"] = "time";
      let exitPrice: number | null = null;
      let px1130: number | null = null;
      for (let x = signalIdx + 2; x < day.bars.length; x++) {
        const b = day.bars[x];
        if (b.hhmm <= "11:30") px1130 = b.close;
        if (exitPrice == null) {
          if (b.low < stopLevel) { exit = "stop"; exitPrice = b.close; }
          else if (b.hhmm >= "10:30") { exit = "time"; exitPrice = b.close; }
        }
        if (b.hhmm > "11:30") break;
      }
      if (exitPrice == null) continue;
      if (Math.abs((exitPrice / entry - 1) * 100) > 25) continue;   // 配信異常の防波堤

      const gross = (exitPrice / entry - 1) * 100;
      trades.push({
        d: day.date, ticker,
        entryTime: entryBar.hhmm, exit,
        grossPct: gross, netPct: gross - COST_PCT,
        net1130Pct: px1130 != null ? (px1130 / entry - 1) * 100 - COST_PCT : null,
      });
    }
  }
  done += chunk.length;
  if (done % 80 === 0) process.stdout.write(`\r  ${done}/${tickers.length}銘柄  トレード ${trades.length}件   `);
}
console.log(`\r  完了: トレード ${trades.length}件 (${new Set(trades.map((t) => t.d)).size}日)          \n`);
if (trades.length < 30) { console.log("事例不足"); process.exit(0); }

// ── 集計 (日ごとに平均 → 日次で t) ──
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const tOf = (xs: number[]) => {
  if (xs.length < 3) return 0;
  const m = mean(xs);
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
  return sd === 0 ? 0 : m / (sd / Math.sqrt(xs.length));
};

const byDay = new Map<string, number[]>();
for (const t of trades) { if (!byDay.has(t.d)) byDay.set(t.d, []); byDay.get(t.d)!.push(t.netPct); }
const dayList = [...byDay.keys()].sort();
const daily = dayList.map((d) => mean(byDay.get(d)!));
const half = Math.floor(dayList.length / 2);
const h1 = daily.slice(0, half), h2 = daily.slice(half);

const nets = trades.map((t) => t.netPct);
const wins = nets.filter((v) => v > 0).length;
const stops = trades.filter((t) => t.exit === "stop");
const times = trades.filter((t) => t.exit === "time");
const alt = trades.map((t) => t.net1130Pct).filter((v): v is number => v != null);

console.log(`📊 結果 (コスト${COST_PCT}%控除後)\n`);
console.log(`  1トレード平均: ${(mean(nets) >= 0 ? "+" : "") + mean(nets).toFixed(3)}%  中央値 ${(median(nets) >= 0 ? "+" : "") + median(nets).toFixed(3)}%  勝率 ${(wins / nets.length * 100).toFixed(1)}%`);
console.log(`  出口の内訳: 時間切れ(10:30) ${times.length}件 平均${(mean(times.map((t) => t.netPct)) >= 0 ? "+" : "") + mean(times.map((t) => t.netPct)).toFixed(2)}% / 損切り ${stops.length}件 平均${mean(stops.map((t) => t.netPct)).toFixed(2)}%`);
console.log(`  エントリー時刻の分布: ${["09:40", "09:50", "10:00"].map((h) => `〜${h}: ${Math.round(trades.filter((t) => t.entryTime <= h).length / trades.length * 100)}%`).join(" / ")}`);
console.log(`\n  日次化 (${dayList.length}日): 平均 ${(mean(daily) >= 0 ? "+" : "") + mean(daily).toFixed(3)}%  t=${tOf(daily).toFixed(2)}`);
console.log(`  前半 ${(mean(h1) >= 0 ? "+" : "") + mean(h1).toFixed(3)}% (t=${tOf(h1).toFixed(2)}) / 後半 ${(mean(h2) >= 0 ? "+" : "") + mean(h2).toFixed(3)}% (t=${tOf(h2).toFixed(2)})`);
console.log(`  参考 (11:30退出版): 平均 ${(mean(alt) >= 0 ? "+" : "") + mean(alt).toFixed(3)}%`);

const pass = mean(daily) > 0 && Math.abs(tOf(daily)) >= 2.5 && Math.sign(mean(h1)) === Math.sign(mean(h2)) && mean(h1) > 0;
console.log(`\n  判定 (宣言: コスト後プラス かつ |t|>=2.5 かつ 前後半同符号): ${pass ? "✅ 候補" : "❌ 不採用"}`);
if (!pass) console.log(`  → 宣言どおりの結論: ${mean(daily) <= 0 ? "形は実在するが、確認を待つと取り分が消える" : "取り分はあるが統計的に弱い"}`);
console.log("");
