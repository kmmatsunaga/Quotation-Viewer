import { NextResponse } from "next/server";
import { BigQuery } from "@google-cloud/bigquery";

/**
 * GET /api/patterns/outcomes — 📏 25パターンの実測成績
 *
 * pattern_outcomes (毎晩 cron で再集計) を返す。
 * 「上昇初期 = 買い」という意見の隣に、「実際に出現後20日でどうだったか」
 * という測定値を並べるための口。テーブルは78行程度なので直接BQを引き、
 * 10分のメモリキャッシュで叩きすぎを防ぐ。
 */

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;

export interface PatternOutcome {
  patternId: string;
  horizon: number;
  n: number;
  winPct: number | null;
  avgRet: number | null;
  medRet: number | null;
  h1Avg: number | null;
  h2Avg: number | null;
  h1Win: number | null;
  h2Win: number | null;
  /** 前半と後半で平均リターンの符号が揃っているか (揃わない成績は時代の産物かも) */
  stable: boolean;
}

let cache: { at: number; data: PatternOutcome[]; updatedAt: string | null } | null = null;
const TTL = 10 * 60 * 1000;

export async function GET() {
  if (cache && Date.now() - cache.at < TTL) {
    return NextResponse.json({ ok: true, outcomes: cache.data, updatedAt: cache.updatedAt, cached: true });
  }
  try {
    const raw = process.env.BQ_SERVICE_ACCOUNT_JSON;
    if (!raw) throw new Error("BQ_SERVICE_ACCOUNT_JSON is not set");
    const bq = new BigQuery({ projectId: BQ_PROJECT, credentials: JSON.parse(raw) });
    const [rows] = await bq.query(`
      SELECT patternId, horizon, n, winPct, avgRet, medRet, h1Avg, h2Avg, h1Win, h2Win,
             FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%SZ', updatedAt) AS updatedAt
      FROM \`${P}.pattern_outcomes\``);
    const data: PatternOutcome[] = (rows as Record<string, unknown>[]).map((r) => ({
      patternId: String(r.patternId),
      horizon: Number(r.horizon),
      n: Number(r.n),
      winPct: r.winPct == null ? null : Number(r.winPct),
      avgRet: r.avgRet == null ? null : Number(r.avgRet),
      medRet: r.medRet == null ? null : Number(r.medRet),
      h1Avg: r.h1Avg == null ? null : Number(r.h1Avg),
      h2Avg: r.h2Avg == null ? null : Number(r.h2Avg),
      h1Win: r.h1Win == null ? null : Number(r.h1Win),
      h2Win: r.h2Win == null ? null : Number(r.h2Win),
      stable: r.h1Avg != null && r.h2Avg != null && Math.sign(Number(r.h1Avg)) === Math.sign(Number(r.h2Avg)),
    }));
    const updatedAt = (rows as { updatedAt?: string }[])[0]?.updatedAt ?? null;
    cache = { at: Date.now(), data, updatedAt };
    return NextResponse.json({ ok: true, outcomes: data, updatedAt });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
