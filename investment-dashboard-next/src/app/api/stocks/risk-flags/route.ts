import { NextRequest, NextResponse } from "next/server";
import { BigQuery } from "@google-cloud/bigquery";

/**
 * GET /api/stocks/risk-flags?tickers=7203,593A,...
 *
 * 🔰🗼 ティアフォー事件 (2026-09-11、−7.7万円の授業料) から生まれた入口検問。
 * 「形はきれいでもイナゴタワーの上」を、買う前に見えるようにする。
 *
 * 返すもの (銘柄ごと):
 *  - daysListed: daily_features の初出からの日数 (null = 履歴なし)
 *  - young: 上場が浅い疑い。判定は2通り —
 *      a) 履歴が存在しない = WARMUP 60日を超えていない極端な新参 (593Aがこれだった)
 *      b) 初出がデータセット開始 (2021-11) より十分後で、365日以内
 *  - ratio: 貸借倍率 (融資残/貸株残、margin_panel 最新行)
 *  - loanDaysToCover: 融資残が平均売買代金の何日分か (回転の限界)
 *  - crowded: ratio>=15 または loanDaysToCover>=8
 *  - noSupplyData: 需給データ自体がない (新参で貸借銘柄ですらない = 検証不能も警告)
 *
 * ⚠ ここでの「信用倍率」は日証金の貸借残ベース。週次の信用残 (全証券) とは
 *   別物で、値は小さめに出る。方向感の検問であって精密測定ではない。
 */

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;
const DATASET_START = "2021-11-01";

export interface RiskFlags {
  ticker: string;
  daysListed: number | null;
  young: boolean;
  ratio: number | null;
  loanDaysToCover: number | null;
  crowded: boolean;
  noSupplyData: boolean;
}

// 10分メモリキャッシュ (同じ銘柄集合を何度も引く画面用)
let cache: { at: number; key: string; data: RiskFlags[] } | null = null;
const TTL = 10 * 60 * 1000;

export async function GET(req: NextRequest) {
  const tickers = (req.nextUrl.searchParams.get("tickers") ?? "")
    .split(",").map((t) => t.trim().toUpperCase()).filter((t) => /^\d{3,4}[0-9A-Z]?$/.test(t)).slice(0, 300);
  if (tickers.length === 0) return NextResponse.json({ ok: true, flags: [] });

  const key = tickers.slice().sort().join(",");
  if (cache && cache.key === key && Date.now() - cache.at < TTL) {
    return NextResponse.json({ ok: true, flags: cache.data, cached: true });
  }

  try {
    const raw = process.env.BQ_SERVICE_ACCOUNT_JSON;
    if (!raw) throw new Error("BQ_SERVICE_ACCOUNT_JSON is not set");
    const bq = new BigQuery({ projectId: BQ_PROJECT, credentials: JSON.parse(raw) });

    const [rows] = await bq.query({
      query: `
        WITH seen AS (
          SELECT ticker, MIN(date) AS firstSeen
          FROM \`${P}.daily_features\`
          WHERE ticker IN UNNEST(@t)
          GROUP BY ticker
        ),
        panel AS (
          SELECT ticker, ratio, loanDaysToCover
          FROM (
            SELECT ticker, ratio, loanDaysToCover,
                   ROW_NUMBER() OVER (PARTITION BY ticker ORDER BY entryDate DESC) AS rn
            FROM \`${P}.margin_panel\`
            WHERE ticker IN UNNEST(@t)
          ) WHERE rn = 1
        )
        SELECT t AS ticker,
               FORMAT_DATE('%Y-%m-%d', s.firstSeen) AS firstSeen,
               DATE_DIFF(CURRENT_DATE('Asia/Tokyo'), s.firstSeen, DAY) AS daysListed,
               p.ratio, p.loanDaysToCover
        FROM UNNEST(@t) AS t
        LEFT JOIN seen s ON s.ticker = t
        LEFT JOIN panel p ON p.ticker = t`,
      params: { t: tickers },
      location: "asia-northeast1",
    });

    const flags: RiskFlags[] = (rows as Record<string, unknown>[]).map((r) => {
      const firstSeen = r.firstSeen as string | null;
      const daysListed = r.daysListed == null ? null : Number(r.daysListed);
      const ratio = r.ratio == null ? null : Math.round(Number(r.ratio) * 10) / 10;
      const dtc = r.loanDaysToCover == null ? null : Math.round(Number(r.loanDaysToCover) * 10) / 10;
      // 初出がデータセット開始直後 = 「2021-11時点で既に上場済み」なので若くない
      const bornInData = firstSeen != null && firstSeen > DATASET_START;
      return {
        ticker: String(r.ticker),
        daysListed,
        young: firstSeen == null || (bornInData && daysListed != null && daysListed <= 365),
        ratio,
        loanDaysToCover: dtc,
        // ⚠ ratio (貸借倍率) は判定に使わない: 貸株残ほぼゼロの健全な大型株で
        //   発散する (トヨタ147倍・キオクシア10,921倍を実測 2026-09-11)。
        //   過熱の物差しは loanDaysToCover のみ。閾値3は実測分布で較正
        //   (最新日1,554銘柄中9銘柄=0.6%。p90=0.4日、p99=2.3日)。
        crowded: dtc != null && dtc >= 3,
        noSupplyData: r.ratio == null,
      };
    });

    cache = { at: Date.now(), key, data: flags };
    return NextResponse.json({ ok: true, flags });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
