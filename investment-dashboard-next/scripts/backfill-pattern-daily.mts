/**
 * 📏 パターン答え合わせのバックフィル (v2 エンジン)
 *
 *   npx tsx scripts/backfill-pattern-daily.mts --dry     # BQ には書かない。出口ルールの検証だけ表示
 *   npx tsx scripts/backfill-pattern-daily.mts --sim-only # 出口検証の表 (pattern_exit_sim) だけ作り直す
 *   npx tsx scripts/backfill-pattern-daily.mts           # pattern_daily_v2 / pattern_outcomes_v2 / pattern_exit_sim を作り直す
 *
 * daily_features の全履歴 (2021-11〜) を【UIと同じ分類エンジン (chart-patterns.ts)】で判定し、
 * 各営業日×銘柄のマスと質 (confidence) を BQ cavka.pattern_daily_v2 に固める。
 * 同じ流れで、買い候補として読める型について「出口の目安 (pattern-exit.ts) どおりに
 * 機械的に出入りしたらどうだったか」も測る。
 *
 * 設計上の決めごと:
 *  1. 【SQLに移植しない】分類器をSQLで書き直すと必ずどこかでUIとズレる。本物のエンジンを回す。
 *  2. 【高値・安値の復元】daily_features は OHLC を生では持たないが、
 *     range = rangePct/100 × 前日終値、low = close − rangePosClose × range で復元できる。
 *  3. 【チャンク処理】FARM_FINGERPRINT(ticker) MOD 12 で12分割。
 *  4. 【旧判定の表には触らない】旧エンジンの pattern_daily / pattern_outcomes はそのまま残し、
 *     新しい判定は *_v2 に書く (判定を変える前と後の成績を並べて見られる。古いコードが残った
 *     環境の定時処理が走っても混ざらない)。
 *
 * 出口検証で自分を騙さないための決めごと (recommend-exit-sim.mts と同じ):
 *  ・合図の翌営業日の寄りで買う。寄りが撤退の線以下 / 利確の線以上なら見送り
 *  ・同じ日に利確と撤退の両方に触れたら「撤退が先」(日足では順序が分からないので不利な側)
 *  ・寄りが線を飛び越えたら寄り値で約定
 *  ・期限ぶんの足が揃わない合図は対象外
 *  ・同じ銘柄を保有中は新しい合図を見送る (連日同じ型が出るため)
 *  ・流動性ゲート: 売買代金1億以上・株価100円以上 (答え合わせ SQL と同じ)
 *  ・比較相手: 同じ入口で「線を使わず期限まで持つだけ」と、全銘柄・全日の「持つだけ」
 *  ・t は合図日ごとの平均を1標本とし、Newey-West (lag=期限) で重なりを補正
 *  ・売買コストは入れていない
 */

import { BigQuery } from "@google-cloud/bigquery";
import { writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectAt, prepareSeries, PATTERNS, type Candle } from "../src/lib/chart-patterns";
import { exitGuide, EXIT_KIND } from "../src/lib/pattern-exit";
import { PATTERN_DAILY_TABLE, PATTERN_OUTCOMES_TABLE, PATTERN_EXIT_SIM_TABLE } from "../src/lib/pattern-outcomes-sql";

const DRY = process.argv.includes("--dry");
const SIM_ONLY = process.argv.includes("--sim-only"); // 出口の目安 (pattern-exit.ts) だけ直したとき用
const WRITE_DAILY = !DRY && !SIM_ONLY;
const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

const CHUNKS = 12;
const MIN_BARS = 80;   // 判定に要る最低本数 (MA75 + 余白)
const HOLDS = [5, 10, 20]; // 期限 (営業日) の候補

const SCHEMA = {
  fields: [
    { name: "date", type: "DATE" },
    { name: "ticker", type: "STRING" },
    { name: "patternId", type: "STRING" },
    { name: "confidence", type: "INT64" },
  ],
};

interface Row {
  ticker: string;
  d: string;
  close: number;
  turnover: number | null;
  openToClosePct: number | null;
  rangePct: number | null;
  rangePosClose: number | null;
}

async function prepareTable() {
  await bq.query({ query: `DROP TABLE IF EXISTS \`${P}.${PATTERN_DAILY_TABLE}\``, location: "asia-northeast1" });
  await bq.query({
    query: `CREATE TABLE \`${P}.${PATTERN_DAILY_TABLE}\` (date DATE, ticker STRING, patternId STRING, confidence INT64) PARTITION BY date`,
    location: "asia-northeast1",
  });
}

function toCandles(rows: Row[]): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const prevClose = i > 0 ? rows[i - 1].close : r.close;
    const open = r.openToClosePct != null ? r.close / (1 + r.openToClosePct / 100) : r.close;
    let high = Math.max(open, r.close);
    let low = Math.min(open, r.close);
    if (r.rangePct != null && r.rangePosClose != null && prevClose > 0) {
      const range = (r.rangePct / 100) * prevClose;
      if (range > 0) {
        low = r.close - r.rangePosClose * range;
        high = low + range;
      }
    }
    out.push({ time: r.d, open, high: Math.max(high, open, r.close), low: Math.min(low, open, r.close), close: r.close, volume: 0 });
  }
  return out;
}

// ── 出口検証の集計 ──
interface Trade { date: string; ret: number; r: number; how: "tp" | "sl" | "time"; hold: number }
const trades = new Map<string, Trade[]>();            // `${patternId}|${AB|C}|${Z}` → trades
const baseline = new Map<number, { sum: number; n: number; byDate: Map<string, [number, number]> }>();
const push = (k: string, t: Trade) => { const a = trades.get(k); if (a) a.push(t); else trades.set(k, [t]); };

/** 合図日 k の翌日寄りで入り、線と期限で出る。入れない / 足が足りないときは null */
function simulate(c: Candle[], k: number, stop: number, target: number, Z: number): Trade | null {
  if (k + Z >= c.length) return null;
  const entry = c[k + 1].open;
  if (!(entry > 0) || entry <= stop || entry >= target) return null;
  const risk = (entry - stop) / entry;
  if (risk < 0.005) return null; // 撤退の線のすぐ上で寄り付いた = 入る余地が無いので見送り
  const holdRet = (c[k + Z].close / entry - 1) * 100;
  for (let j = k + 1; j <= k + Z; j++) {
    const b = c[j];
    if (b.low <= stop) {
      const px = j > k + 1 && b.open < stop ? b.open : stop;
      return { date: String(c[k].time), ret: (px / entry - 1) * 100, r: (px / entry - 1) / risk, how: "sl", hold: holdRet };
    }
    if (b.high >= target) {
      const px = j > k + 1 && b.open > target ? b.open : target;
      return { date: String(c[k].time), ret: (px / entry - 1) * 100, r: (px / entry - 1) / risk, how: "tp", hold: holdRet };
    }
  }
  return { date: String(c[k].time), ret: holdRet, r: holdRet / 100 / risk, how: "time", hold: holdRet };
}

const t0 = Date.now();
console.log(`📏 パターン答え合わせバックフィル (v2)${DRY ? " — DRY: BQ には書きません" : ""}`);
if (WRITE_DAILY) await prepareTable();

let totalRows = 0;
const tmpDir = join(tmpdir(), "cavka-pattern-backfill");
mkdirSync(tmpDir, { recursive: true });
const gradeCount = new Map<string, number[]>();

for (let chunk = 0; chunk < CHUNKS; chunk++) {
  const [rows] = await bq.query({
    query: `
      SELECT ticker, FORMAT_DATE('%Y-%m-%d', date) AS d, close, turnover,
             openToClosePct, rangePct, rangePosClose
      FROM \`${P}.daily_features\`
      WHERE MOD(ABS(FARM_FINGERPRINT(ticker)), ${CHUNKS}) = ${chunk}
        AND close IS NOT NULL AND close > 0
      ORDER BY ticker, date`,
    location: "asia-northeast1",
  });

  const lines: string[] = [];
  let i = 0;
  const all = rows as Row[];
  while (i < all.length) {
    let j = i;
    while (j < all.length && all[j].ticker === all[i].ticker) j++;
    const series = all.slice(i, j);
    if (series.length >= MIN_BARS) {
      const candles = toCandles(series);
      const S = prepareSeries(candles);
      // 保有中は新しい合図を見送る: 流れ (AB / C) × 期限ごとに「次に入れる足」を持つ
      const freeAt = new Map<string, number>();
      for (let k = MIN_BARS - 1; k < candles.length; k++) {
        const det = detectAt(S, k, "daily");
        if (!det) continue;
        lines.push(JSON.stringify({ date: series[k].d, ticker: series[0].ticker, patternId: det.pattern.id, confidence: det.confidence }));
        const gc = gradeCount.get(det.pattern.id) ?? [0, 0, 0];
        gc[det.grade === "A" ? 0 : det.grade === "B" ? 1 : 2]++;
        gradeCount.set(det.pattern.id, gc);

        const liquid = (series[k].turnover ?? 0) >= 1e8 && series[k].close >= 100;
        if (!liquid) continue;
        // 物差し: 全銘柄・全日を翌日寄りから「持つだけ」
        for (const Z of HOLDS) {
          if (k + Z >= candles.length) continue;
          const e = candles[k + 1].open;
          if (!(e > 0)) continue;
          const ret = (candles[k + Z].close / e - 1) * 100;
          if (Math.abs(ret) > 100) continue;
          let b = baseline.get(Z);
          if (!b) { b = { sum: 0, n: 0, byDate: new Map() }; baseline.set(Z, b); }
          b.sum += ret; b.n++;
          const d = b.byDate.get(series[k].d) ?? [0, 0];
          d[0] += ret; d[1]++;
          b.byDate.set(series[k].d, d);
        }
        if (!EXIT_KIND[det.pattern.id]) continue;
        const g = exitGuide(det.pattern.id, det.features, "daily");
        if (!g) continue;
        const stream = det.grade === "C" ? "C" : "AB";
        for (const Z of HOLDS) {
          const fk = `${stream}|${Z}`;
          if ((freeAt.get(fk) ?? 0) > k) continue;
          const tr = simulate(candles, k, g.stop, g.target, Z);
          if (!tr || Math.abs(tr.hold) > 100) continue;
          push(`${det.pattern.id}|${stream}|${Z}`, tr);
          freeAt.set(fk, k + Z + 1);
        }
      }
    }
    i = j;
  }

  if (WRITE_DAILY) {
    const file = join(tmpDir, `chunk${chunk}.jsonl`);
    writeFileSync(file, lines.join("\n"));
    await bq.dataset("cavka").table(PATTERN_DAILY_TABLE).load(file, {
      sourceFormat: "NEWLINE_DELIMITED_JSON",
      schema: SCHEMA,
      writeDisposition: "WRITE_APPEND",
    });
    unlinkSync(file);
  }
  totalRows += lines.length;
  console.log(`  chunk ${chunk + 1}/${CHUNKS}: 入力${all.length.toLocaleString()}行 → 判定${lines.length.toLocaleString()}行 (累計${totalRows.toLocaleString()}, ${((Date.now() - t0) / 1000).toFixed(0)}s)`);
}

// ── 出口検証の結果 ──
/** 合図日ごとの平均を1標本にして、Newey-West (lag) で t を出す */
function nwT(byDate: Map<string, number>, lag: number): number {
  const days = [...byDate.keys()].sort();
  const x = days.map((d) => byDate.get(d)!);
  const n = x.length;
  if (n < 30) return NaN;
  const mean = x.reduce((a, b) => a + b, 0) / n;
  const e = x.map((v) => v - mean);
  let v = e.reduce((a, b) => a + b * b, 0) / n;
  for (let L = 1; L <= Math.min(lag, n - 1); L++) {
    let cov = 0;
    for (let t = L; t < n; t++) cov += e[t] * e[t - L];
    v += 2 * (1 - L / (lag + 1)) * (cov / n);
  }
  return v > 0 ? mean / Math.sqrt(v / n) : NaN;
}
const med = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const r2 = (v: number) => Math.round(v * 100) / 100;

const simRows: Record<string, unknown>[] = [];
console.log("\n🎯 出口の目安どおりに出入りした場合 (買い候補の型、翌日寄りで入る、コスト未控除)");
console.log("型          等級 期限     n   勝率  平均%  中央%  平均R  利確/撤退/期限   持つだけ%  全体の持つだけ%  差のt");
for (const p of PATTERNS) {
  if (!EXIT_KIND[p.id]) continue;
  for (const stream of ["AB", "C"]) {
    for (const Z of HOLDS) {
      const arr = trades.get(`${p.id}|${stream}|${Z}`) ?? [];
      if (arr.length < 30) continue;
      const n = arr.length;
      const avg = arr.reduce((a, t) => a + t.ret, 0) / n;
      const hold = arr.reduce((a, t) => a + t.hold, 0) / n;
      const b = baseline.get(Z)!;
      // 合図日ごと: 型の平均 − その日の全体の平均 (同じ日どうしで比べる)
      const byDate = new Map<string, [number, number]>();
      for (const t of arr) { const d = byDate.get(t.date) ?? [0, 0]; d[0] += t.ret; d[1]++; byDate.set(t.date, d); }
      const diff = new Map<string, number>();
      for (const [d, [s, c]] of byDate) { const bd = b.byDate.get(d); if (bd) diff.set(d, s / c - bd[0] / bd[1]); }
      const t = nwT(diff, Z);
      const row = {
        patternId: p.id, grade: stream, holdDays: Z, n,
        winPct: r2((arr.filter((x) => x.ret > 0).length / n) * 100),
        avgRet: r2(avg), medRet: r2(med(arr.map((x) => x.ret))),
        avgR: r2(arr.reduce((a, x) => a + x.r, 0) / n),
        tpPct: r2((arr.filter((x) => x.how === "tp").length / n) * 100),
        slPct: r2((arr.filter((x) => x.how === "sl").length / n) * 100),
        timePct: r2((arr.filter((x) => x.how === "time").length / n) * 100),
        holdOnlyRet: r2(hold), baselineRet: r2(b.sum / b.n),
        tVsBaseline: Number.isFinite(t) ? r2(t) : null,
      };
      simRows.push(row);
      console.log(
        `${p.id.padEnd(9)}  ${stream.padEnd(3)} ${String(Z).padStart(3)}日 ${String(n).padStart(6)}  ${String(row.winPct).padStart(5)}  ${String(row.avgRet).padStart(5)}  ${String(row.medRet).padStart(5)}  ${String(row.avgR).padStart(5)}  ${String(Math.round(row.tpPct)).padStart(3)}/${String(Math.round(row.slPct)).padStart(3)}/${String(Math.round(row.timePct)).padStart(3)}      ${String(row.holdOnlyRet).padStart(6)}      ${String(row.baselineRet).padStart(6)}     ${row.tVsBaseline ?? "—"}`
      );
    }
  }
}
console.log("\n等級の内訳 (全行):");
for (const p of PATTERNS) {
  const g = gradeCount.get(p.id) ?? [0, 0, 0];
  const n = g[0] + g[1] + g[2];
  console.log(`  ${p.id.padEnd(9)} ${String(n).padStart(8)}  A ${Math.round((g[0] / Math.max(1, n)) * 100)}%  B ${Math.round((g[1] / Math.max(1, n)) * 100)}%  C ${Math.round((g[2] / Math.max(1, n)) * 100)}%`);
}

if (WRITE_DAILY) {
  console.log("\n📊 pattern_outcomes (実測成績) を集計中…");
  const { buildPatternOutcomesSql } = await import("../src/lib/pattern-outcomes-sql");
  await bq.query({ query: buildPatternOutcomesSql(BQ_PROJECT), location: "asia-northeast1" });
}
if (!DRY) {
  // 出口検証の結果も固める (画面の「出口の目安」の横に実測として出す)
  const file = join(tmpDir, "exit-sim.jsonl");
  writeFileSync(file, simRows.map((r) => JSON.stringify({ ...r, updatedAt: new Date().toISOString() })).join("\n"));
  await bq.query({ query: `DROP TABLE IF EXISTS \`${P}.${PATTERN_EXIT_SIM_TABLE}\``, location: "asia-northeast1" });
  await bq.dataset("cavka").table(PATTERN_EXIT_SIM_TABLE).load(file, {
    sourceFormat: "NEWLINE_DELIMITED_JSON",
    autodetect: true,
    writeDisposition: "WRITE_TRUNCATE",
  });
  unlinkSync(file);

  const [stat] = await bq.query(`
    SELECT patternId, horizon, n, winPct, avgRet, h1Avg, h2Avg
    FROM \`${P}.${PATTERN_OUTCOMES_TABLE}\`
    WHERE horizon = 20
    ORDER BY patternId`);
  console.log("✅ 完了。horizon=20 のプレビュー:");
  for (const r of stat as Record<string, unknown>[]) {
    console.log(`  ${String(r.patternId).padEnd(14)} n=${String(r.n).padStart(8)} win=${r.winPct}% avg=${r.avgRet}% (前半${r.h1Avg}% / 後半${r.h2Avg}%)`);
  }
}
console.log(`⏱ 所要 ${((Date.now() - t0) / 1000 / 60).toFixed(1)}分`);
