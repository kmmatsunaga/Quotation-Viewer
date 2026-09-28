import { NextRequest, NextResponse } from "next/server";
import { BigQuery } from "@google-cloud/bigquery";
import { getCronOrigin } from "@/lib/cron-origin";

/**
 * GET /api/lab/board — 🧪 研究ボード (いま測っていること・養生中・判定済み・地図)
 *
 * 2026-09-29 ユーザー要望「いま取り組んでいることを Cavka のページで可視化」。
 * 台帳は BQ cavka.research_board (宣言→測定→養生→採用/棄却/地図)。
 * 養生の進捗は /api/ops/health の walkforward 待ち行列と pattern_candidates* の件数を束ねる。
 */

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;

let cache: { at: number; body: unknown } | null = null;
const TTL = 5 * 60 * 1000;

export async function GET(req: NextRequest) {
  if (cache && Date.now() - cache.at < TTL) return NextResponse.json(cache.body);
  try {
    const raw = process.env.BQ_SERVICE_ACCOUNT_JSON;
    if (!raw) throw new Error("BQ_SERVICE_ACCOUNT_JSON is not set");
    const bq = new BigQuery({ projectId: BQ_PROJECT, credentials: JSON.parse(raw) });
    const origin = getCronOrigin(req);

    const [[board], [factory], ops] = await Promise.all([
      bq.query({
        location: "asia-northeast1",
        query: `
          SELECT id, grp, title, subject, trigger, horizon, expect, status,
                 FORMAT_DATE('%Y-%m-%d', declaredAt) AS declaredAt,
                 FORMAT_DATE('%Y-%m-%d', measuredAt) AS measuredAt,
                 n, effect, tStat, h1, h2, note, link
          FROM \`${P}.research_board\`
          ORDER BY declaredAt DESC, id`,
      }),
      bq.query({
        location: "asia-northeast1",
        query: `
          SELECT 'day' AS k, status, COUNT(*) AS n FROM \`${P}.pattern_candidates\` GROUP BY status
          UNION ALL SELECT 'mid', status, COUNT(*) FROM \`${P}.pattern_candidates_mid\` GROUP BY status
          UNION ALL SELECT 'surge', status, COUNT(*) FROM \`${P}.pattern_candidates_surge\` GROUP BY status`,
      }),
      fetch(`${origin}/api/ops/health`, { cache: "no-store" }).then((r) => r.json()).catch(() => null),
    ]);

    const body = {
      ok: true,
      generatedAt: new Date().toISOString(),
      hypotheses: board,
      factory,
      walkforward: { queue: ops?.queue ?? [], recent: ops?.recent ?? [] },
      opsWorst: ops?.worst ?? null,
    };
    cache = { at: Date.now(), body };
    return NextResponse.json(body);
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
