import { NextRequest, NextResponse } from "next/server";
import { BigQuery } from "@google-cloud/bigquery";
import { detectPattern, type Candle } from "@/lib/chart-patterns";
import { buildPatternOutcomesSql, PATTERN_DAILY_TABLE } from "@/lib/pattern-outcomes-sql";

/**
 * GET /api/cron/pattern-outcomes — 📏 パターン答え合わせの日次更新
 * (平日 JST 20:45 = UTC 11:45、daily-features 17:00 / margin-panel 20:30 の後)
 *
 *  1. 最新営業日の全銘柄を【UIと同じエンジン】で判定 → pattern_daily に追記
 *  2. pattern_outcomes (25パターン×3ホライズンの実測成績) を再集計
 *
 * 判定には直近240営業日の履歴を使う (v2 エンジンは「チャートに映る長さ」= 長期線の約3倍で
 * 値動きの大きさを測り、2倍の長さで横ばいかどうかを見るため)。画面 (10年) と同じ判定になる長さ。
 * 行数が多いので BQ の結果は流しながら銘柄ごとに処理する (全行をメモリに載せない)。
 * pattern_daily に最新日が既にあれば冪等スキップ。
 */

const CRON_SECRET = process.env.CRON_SECRET;
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;
export const maxDuration = 300;
export const dynamic = "force-dynamic";

const MIN_BARS = 80;
const HISTORY_DAYS = 240;

interface Row {
  ticker: string;
  d: string;
  close: number;
  openToClosePct: number | null;
  rangePct: number | null;
  rangePosClose: number | null;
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

export async function GET(req: NextRequest) {
  const dry = req.nextUrl.searchParams.get("dry") === "1";
  // 確認用: dry のときだけ、本日分が処理済みでも判定まで通す (書き込みはしない)
  const force = dry && req.nextUrl.searchParams.get("force") === "1";
  const authHeader = req.headers.get("authorization");
  if (!dry && CRON_SECRET && authHeader !== `Bearer ${CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  try {
    const raw = process.env.BQ_SERVICE_ACCOUNT_JSON;
    if (!raw) throw new Error("BQ_SERVICE_ACCOUNT_JSON is not set");
    const bq = new BigQuery({ projectId: BQ_PROJECT, credentials: JSON.parse(raw) });

    const [[dRow]] = await bq.query(`
      SELECT FORMAT_DATE('%Y-%m-%d', MAX(date)) AS d FROM \`${P}.daily_features\``);
    const today = (dRow as { d: string }).d;

    const [[pRow]] = await bq.query(`
      SELECT FORMAT_DATE('%Y-%m-%d', MAX(date)) AS d FROM \`${P}.${PATTERN_DAILY_TABLE}\``);
    const lastDone = (pRow as { d: string | null }).d;
    if (lastDone === today && !force) {
      return NextResponse.json({ ok: true, today, note: "本日分は処理済み (冪等)" });
    }

    const stream = bq.createQueryStream({
      query: `
        WITH days AS (
          SELECT DISTINCT date FROM \`${P}.daily_features\`
          ORDER BY date DESC LIMIT ${HISTORY_DAYS}
        )
        SELECT ticker, FORMAT_DATE('%Y-%m-%d', date) AS d, close,
               openToClosePct, rangePct, rangePosClose
        FROM \`${P}.daily_features\`
        WHERE date >= (SELECT MIN(date) FROM days)
          AND close IS NOT NULL AND close > 0
        ORDER BY ticker, date`,
      location: "asia-northeast1",
    });

    const inserts: { date: string; ticker: string; patternId: string; confidence: number }[] = [];
    // 最新日の行を持つ銘柄だけ、その日を判定
    const flush = (series: Row[]) => {
      if (series.length < MIN_BARS || series[series.length - 1].d !== today) return;
      const det = detectPattern(toCandles(series), "daily", 1, series.length - 1);
      if (det.length > 0) {
        inserts.push({ date: today, ticker: series[0].ticker, patternId: det[0].pattern.id, confidence: Math.round(det[0].confidence) });
      }
    };
    let cur: Row[] = [];
    for await (const r of stream as AsyncIterable<Row>) {
      if (cur.length > 0 && cur[0].ticker !== r.ticker) { flush(cur); cur = []; }
      cur.push(r);
    }
    if (cur.length > 0) flush(cur);

    if (dry) {
      const byGrade = { A: 0, B: 0, C: 0 };
      for (const r of inserts) byGrade[r.confidence >= 72 ? "A" : r.confidence >= 52 ? "B" : "C"]++;
      return NextResponse.json({ ok: true, today, wouldInsert: inserts.length, byGrade, dry: true });
    }

    // pattern_daily は既存テーブルなので streaming insert でよい (DDL直後の罠は該当しない)
    const table = bq.dataset("cavka").table(PATTERN_DAILY_TABLE);
    for (let k = 0; k < inserts.length; k += 500) {
      await table.insert(inserts.slice(k, k + 500));
    }

    // 実測成績を再集計
    await bq.query({ query: buildPatternOutcomesSql(BQ_PROJECT), location: "asia-northeast1" });

    return NextResponse.json({ ok: true, today, inserted: inserts.length, outcomesRefreshed: true });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
