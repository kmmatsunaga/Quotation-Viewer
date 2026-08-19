import { NextRequest, NextResponse } from "next/server";
import { BigQuery } from "@google-cloud/bigquery";
import { buildMarginPanelSql } from "@/lib/margin-panel-sql";

/**
 * GET /api/cron/margin-panel — 🏗 需給検定パネルの自動更新
 *
 * なぜ必要か (2026-08-14):
 *   ウォークフォワード判定 (/api/cron/walkforward) は margin_panel を読む。
 *   パネルが手動更新のままだと、12月の判定日に中身が8月のままになり、
 *   【新データの観測が永遠に0のまま = 判定が始まらない】という静かな失敗になる。
 *   しかも「手動項目」として監視の許容を緩くしていたので赤くならない。
 *   同じ型の事故 (labeled の11日停止・market_cap の12日停止) を今日2件直した直後なので、
 *   ここは自動化して監視対象に載せる。
 *
 * 実行: 毎日 JST 20:30 (日証金の取り込み JST20:00 の直後)
 * SQL は scripts/build-margin-panel.mts と共有 (src/lib/margin-panel-sql.ts)。
 * CREATE OR REPLACE は同じパーティション構成なら安全で、失敗時は旧テーブルが残る。
 */

const CRON_SECRET = process.env.CRON_SECRET;
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;

export const maxDuration = 300;
export const dynamic = "force-dynamic";

function getBq(): BigQuery {
  const raw = process.env.BQ_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("BQ_SERVICE_ACCOUNT_JSON is not set");
  return new BigQuery({ projectId: BQ_PROJECT, credentials: JSON.parse(raw) });
}

export async function GET(req: NextRequest) {
  const dry = req.nextUrl.searchParams.get("dry") === "1";
  const authHeader = req.headers.get("authorization");
  if (!dry && CRON_SECRET && authHeader !== `Bearer ${CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const startedAt = Date.now();
  try {
    const bq = getBq();
    const sql = buildMarginPanelSql(BQ_PROJECT);

    if (dry) {
      // dryRun ではジョブが作られないので getMetadata() は呼べない。
      // 見積もりは最初のレスポンス (job.metadata) に入っている。
      const [job] = await bq.createQueryJob({ query: sql, dryRun: true, location: "asia-northeast1" });
      const bytes = Number(job.metadata?.statistics?.totalBytesProcessed ?? 0);
      return NextResponse.json({
        ok: true, dry: true, estimatedScanGB: Math.round(bytes / 1e7) / 100,
      });
    }

    const [job] = await bq.createQueryJob({ query: sql, location: "asia-northeast1" });
    await job.getQueryResults();
    const [meta] = await job.getMetadata();

    const [[s]] = await bq.query(`
      SELECT COUNT(*) AS n, COUNT(DISTINCT entryDate) AS days, COUNT(DISTINCT ticker) AS tickers,
             FORMAT_DATE('%Y-%m-%d', MAX(entryDate)) AS lastEntry,
             COUNTIF(fwd20 IS NOT NULL) AS withFwd20
      FROM \`${P}.margin_panel\``);

    return NextResponse.json({
      ok: true,
      rows: Number(s.n), days: Number(s.days), tickers: Number(s.tickers),
      lastEntry: s.lastEntry, withFwd20: Number(s.withFwd20),
      scanGB: Math.round(Number(meta.statistics?.totalBytesProcessed ?? 0) / 1e7) / 100,
      elapsedMs: Date.now() - startedAt,
    });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message, elapsedMs: Date.now() - startedAt }, { status: 500 });
  }
}
