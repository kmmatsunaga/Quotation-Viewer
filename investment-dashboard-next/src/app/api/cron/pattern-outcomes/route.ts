import { NextRequest, NextResponse } from "next/server";
import { BigQuery } from "@google-cloud/bigquery";
import { detectPattern, type Candle } from "@/lib/chart-patterns";
import { buildPatternOutcomesSql } from "@/lib/pattern-outcomes-sql";

/**
 * GET /api/cron/pattern-outcomes — 📏 パターン答え合わせの日次更新
 * (平日 JST 20:45 = UTC 11:45、daily-features 17:00 / margin-panel 20:30 の後)
 *
 *  1. 最新営業日の全銘柄を【UIと同じエンジン】で判定 → pattern_daily に追記
 *  2. pattern_outcomes (25パターン×3ホライズンの実測成績) を再集計
 *
 * 判定には直近130営業日の履歴が要る (MA75+余白80本)。
 * pattern_daily に最新日が既にあれば冪等スキップ。
 */

const CRON_SECRET = process.env.CRON_SECRET;
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;
export const maxDuration = 300;
export const dynamic = "force-dynamic";

const MIN_BARS = 80;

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
    out.push({ time: r.d, open, high, low, close: r.close, volume: 0 });
  }
  return out;
}

export async function GET(req: NextRequest) {
  const dry = req.nextUrl.searchParams.get("dry") === "1";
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
      SELECT FORMAT_DATE('%Y-%m-%d', MAX(date)) AS d FROM \`${P}.pattern_daily\``);
    const lastDone = (pRow as { d: string | null }).d;
    if (lastDone === today) {
      return NextResponse.json({ ok: true, today, note: "本日分は処理済み (冪等)" });
    }

    // 直近130営業日の履歴 (判定に MA75+余白 が必要)
    const [rows] = await bq.query({
      query: `
        WITH days AS (
          SELECT DISTINCT date FROM \`${P}.daily_features\`
          ORDER BY date DESC LIMIT 130
        )
        SELECT ticker, FORMAT_DATE('%Y-%m-%d', date) AS d, close,
               openToClosePct, rangePct, rangePosClose
        FROM \`${P}.daily_features\`
        WHERE date >= (SELECT MIN(date) FROM days)
          AND close IS NOT NULL AND close > 0
        ORDER BY ticker, date`,
      location: "asia-northeast1",
    });

    const all = rows as Row[];
    const inserts: { date: string; ticker: string; patternId: string; confidence: number }[] = [];
    let i = 0;
    while (i < all.length) {
      let j = i;
      while (j < all.length && all[j].ticker === all[i].ticker) j++;
      const series = all.slice(i, j);
      // 最新日の行を持つ銘柄だけ、その日を判定
      if (series.length >= MIN_BARS && series[series.length - 1].d === today) {
        const det = detectPattern(toCandles(series), "daily", 1, series.length - 1);
        if (det.length > 0) {
          inserts.push({ date: today, ticker: series[0].ticker, patternId: det[0].pattern.id, confidence: Math.round(det[0].confidence) });
        }
      }
      i = j;
    }

    if (dry) return NextResponse.json({ ok: true, today, wouldInsert: inserts.length, dry: true });

    // pattern_daily は既存テーブルなので streaming insert でよい (DDL直後の罠は該当しない)
    const table = bq.dataset("cavka").table("pattern_daily");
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
