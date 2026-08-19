/**
 * 🔎 探索: 朝の急落 → 下げ止まり → 一時的な戻り → 再びだれる、は本当か
 *
 *   npx tsx scripts/explore-morning-plunge-path.mts [maxTickers] [days]
 *
 * ユーザーの観察 (2026-08-19、デイトレの肌感):
 *   「朝一気に下落し、10〜30分で下げ止まり、そこから上がる。
 *     そこからまた緩やかに下がる。そういう形が結構ある」
 *
 * 日足では測れないので、Yahoo の5分足 (過去60日ぶんが取れる) で
 * 【平均的な日中の軌跡そのもの】を描く。
 *
 * 事象の定義:
 *   ・9:30時点で前日終値から -5% 以下 (朝の急落)
 *   ・9:30 を錨 (アンカー) にして、以後の各時刻の平均リターンを並べる
 *   ・「朝の安値からの戻り」も別途測る (下げ止まりからの反発の大きさ)
 *
 * 統制群: 同じ日の、急落していない銘柄の同時刻の動き。
 *   「その日は後場に全体が動いた」を形と誤読しないため。
 *
 * ⚠ 探索であって検定ではない。形が見えたら事前宣言して測り直す。
 * ⚠ 5分足は約定ベースの近似で、寄り板の特別気配などは正確に再現できない。
 */

import { BigQuery } from "@google-cloud/bigquery";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

const MAX_TICKERS = Number(process.argv[2] ?? 400);
const PLUNGE_PCT = -5;          // 「朝の急落」の閾値 (9:30時点、前日終値比)
const CONCURRENCY = 8;
const YF = { "User-Agent": "Mozilla/5.0" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 追跡する時刻 (JST)。11:30-12:30 は昼休み
const MARKS = ["09:30", "09:45", "10:00", "10:30", "11:00", "11:30", "13:00", "14:00", "15:00", "15:30"] as const;

interface DayBars { date: string; times: string[]; closes: number[]; lows: number[] }

async function fetch5m(ticker: string): Promise<DayBars[] | null> {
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
      const byDay = new Map<string, DayBars>();
      for (let i = 0; i < ts.length; i++) {
        const c = q.close?.[i], lo = q.low?.[i];
        if (typeof c !== "number" || !isFinite(c)) continue;
        const d = new Date(ts[i] * 1000 + 9 * 3600 * 1000);
        const dateStr = d.toISOString().slice(0, 10);
        const hhmm = d.toISOString().slice(11, 16);
        let e = byDay.get(dateStr);
        if (!e) { e = { date: dateStr, times: [], closes: [], lows: [] }; byDay.set(dateStr, e); }
        e.times.push(hhmm); e.closes.push(c); e.lows.push(typeof lo === "number" && isFinite(lo) ? lo : c);
      }
      return [...byDay.values()].filter((d) => d.closes.length >= 30);
    } catch { if (a === 2) return null; }
  }
  return null;
}

/** その日の系列から、指定時刻「以前で最後」の終値を返す */
function priceAt(day: DayBars, hhmm: string): number | null {
  let best: number | null = null;
  for (let i = 0; i < day.times.length; i++) {
    if (day.times[i] <= hhmm) best = day.closes[i];
    else break;
  }
  return best;
}
function lowUntil(day: DayBars, hhmm: string): number | null {
  let lo: number | null = null;
  for (let i = 0; i < day.times.length; i++) {
    if (day.times[i] > hhmm) break;
    lo = lo == null ? day.lows[i] : Math.min(lo, day.lows[i]);
  }
  return lo;
}

// ── 対象銘柄: 流動性上位 ──
const [uRows] = await bq.query(`
  SELECT ticker FROM \`${BQ_PROJECT}.cavka.daily_features\`
  WHERE date >= DATE_SUB(CURRENT_DATE('Asia/Tokyo'), INTERVAL 90 DAY) AND close >= 100
  GROUP BY ticker
  HAVING APPROX_QUANTILES(turnover,100)[OFFSET(50)] >= 3e8
  ORDER BY APPROX_QUANTILES(turnover,100)[OFFSET(50)] DESC
  LIMIT ${MAX_TICKERS}
`);
const tickers = (uRows as { ticker: string }[]).map((r) => r.ticker);
console.log(`🔎 朝の急落の日中軌跡 (5分足×60日)  対象 ${tickers.length}銘柄  急落定義: 9:30に前日終値比 ${PLUNGE_PCT}%以下\n`);

// ── 収集 ──
type Path = Record<string, number>;   // mark → 9:30比リターン%
const plunge: { d: string; path: Path; bounceFromLow: number; lowTime: string }[] = [];
const ctlByDay = new Map<string, { sum: Path; n: number }>();
let done = 0;

for (let i = 0; i < tickers.length; i += CONCURRENCY) {
  const chunk = tickers.slice(i, i + CONCURRENCY);
  const results = await Promise.all(chunk.map(fetch5m));
  for (const days of results) {
    if (!days) continue;
    for (let k = 1; k < days.length; k++) {
      const prev = days[k - 1], day = days[k];
      const prevClose = prev.closes[prev.closes.length - 1];
      const p930 = priceAt(day, "09:30");
      if (!prevClose || !p930) continue;
      const gap930 = (p930 / prevClose - 1) * 100;

      const path: Path = {};
      let okAll = true;
      for (const m of MARKS) {
        const p = priceAt(day, m);
        if (p == null) { okAll = false; break; }
        path[m] = (p / p930 - 1) * 100;
      }
      if (!okAll) continue;
      // 異常バー (配信事故) を除外
      if (Object.values(path).some((v) => Math.abs(v) > 30) || Math.abs(gap930) > 35) continue;

      if (gap930 <= PLUNGE_PCT) {
        // 朝の安値と、そこからの戻り (11:30まで)
        const lo = lowUntil(day, "10:00");
        const p1130 = priceAt(day, "11:30");
        let lowTime = "09:30";
        for (let x = 0; x < day.times.length && day.times[x] <= "10:00"; x++) {
          if (day.lows[x] === lo) lowTime = day.times[x];
        }
        plunge.push({
          d: day.date, path,
          bounceFromLow: lo && p1130 ? (p1130 / lo - 1) * 100 : 0,
          lowTime,
        });
      } else if (gap930 > -2 && gap930 < 2) {
        // 統制群: その日の「普通に寄った銘柄」
        const c = ctlByDay.get(day.date) ?? { sum: Object.fromEntries(MARKS.map((m) => [m, 0])), n: 0 };
        for (const m of MARKS) c.sum[m] += path[m];
        c.n++;
        ctlByDay.set(day.date, c);
      }
    }
  }
  done += chunk.length;
  if (done % 80 === 0) process.stdout.write(`\r  ${done}/${tickers.length}銘柄  急落事例 ${plunge.length}件   `);
}
console.log(`\r  完了: 急落事例 ${plunge.length}件 (${new Set(plunge.map((p) => p.d)).size}日)          \n`);
if (plunge.length < 50) { console.log("事例が少なすぎます"); process.exit(0); }

// ── 平均軌跡 (9:30 = 0% の錨) ──
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };

console.log(`  時刻     急落銘柄(平均)  中央値    統制群(通常寄り)   差`);
for (const m of MARKS) {
  const sig = plunge.map((p) => p.path[m]);
  const ctlDaily: number[] = [];
  for (const p of plunge) {
    const c = ctlByDay.get(p.d);
    if (c && c.n >= 5) ctlDaily.push(c.sum[m] / c.n);
  }
  const sMean = mean(sig), sMed = median(sig), cMean = ctlDaily.length ? mean(ctlDaily) : 0;
  const bar = "█".repeat(Math.max(0, Math.round((sMean + 1.5) * 8)));
  console.log(
    `  ${m}   ${(sMean >= 0 ? "+" : "") + sMean.toFixed(2)}%`.padEnd(18) +
    `${(sMed >= 0 ? "+" : "") + sMed.toFixed(2)}%`.padEnd(10) +
    `${(cMean >= 0 ? "+" : "") + cMean.toFixed(2)}%`.padEnd(12) +
    `${(sMean - cMean >= 0 ? "+" : "") + (sMean - cMean).toFixed(2)}%  ${bar}`,
  );
}

// ── 「下げ止まり→戻り」の分布 ──
console.log(`\n  朝の安値 (10:00までの最安値) からの前場の戻り:`);
const bounces = plunge.map((p) => p.bounceFromLow).filter((v) => isFinite(v));
console.log(`    平均 +${mean(bounces).toFixed(2)}% / 中央値 +${median(bounces).toFixed(2)}%`);
const posRate = (bounces.filter((v) => v > 0).length / bounces.length) * 100;
const bigRate = (bounces.filter((v) => v >= 2).length / bounces.length) * 100;
console.log(`    安値より上で前場を終えた率 ${posRate.toFixed(0)}% / +2%以上戻した率 ${bigRate.toFixed(0)}%`);
const lowDist = new Map<string, number>();
for (const p of plunge) lowDist.set(p.lowTime <= "09:35" ? "〜09:35" : p.lowTime <= "09:50" ? "09:40-50" : "09:55-10:00", (lowDist.get(p.lowTime <= "09:35" ? "〜09:35" : p.lowTime <= "09:50" ? "09:40-50" : "09:55-10:00") ?? 0) + 1);
console.log(`    安値をつけた時間帯: ${[...lowDist].map(([k, v]) => `${k}: ${Math.round(v / plunge.length * 100)}%`).join(" / ")}`);
console.log(`\n※ 探索です。9:30以降の各時刻は【9:30に買った場合】の損益に相当\n`);
