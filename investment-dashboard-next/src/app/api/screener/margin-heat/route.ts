import { NextRequest, NextResponse } from "next/server";
import { BigQuery } from "@google-cloud/bigquery";

/**
 * GET /api/screener/margin-heat
 *
 * 🔥 需給の温度計 — 日証金の貸借残高から「いま誰がどちらに溜まっているか」を出す。
 *
 * ⚠ これは【記述】であって予測ではない。
 *   「買い残が多い→下がる」はまだ検定していない (H10-H14、データ蓄積待ち)。
 *   だから順位は付けるが、売買の推奨は一切しない。
 *
 * 3つの見方を返す:
 *   crowded : 融資残高が大きい = 個人の買いが溜まっている銘柄
 *   squeeze : 貸借倍率が1未満 = 売り長。踏み上げが起きうる形
 *   surging : 直近5営業日で融資残高が急増した銘柄 (新規の群衆流入)
 */

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const BQ_PROJECT = "booking-data-388605";

function getBq(): BigQuery {
  const raw = process.env.BQ_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("BQ_SERVICE_ACCOUNT_JSON is not set");
  return new BigQuery({ projectId: BQ_PROJECT, credentials: JSON.parse(raw) });
}

export async function GET(req: NextRequest) {
  const limit = Math.min(Number(req.nextUrl.searchParams.get("limit") ?? 20), 50);
  try {
    const bq = getBq();

    // 履歴テーブル (jsf_history) を主に見る。無い日は日次テーブルで補う設計にはせず、
    // 「最新日」をデータ自身に決めさせる (日付を推測しないため)。
    const [latestRows] = await bq.query(`
      SELECT FORMAT_DATE('%Y-%m-%d', MAX(date)) AS d
      FROM \`${BQ_PROJECT}.cavka.jsf_history\`
    `);
    const latest = (latestRows as { d: string | null }[])[0]?.d;
    if (!latest) return NextResponse.json({ ok: true, empty: true, note: "まだデータがありません" });

    const [rows] = await bq.query({
      query: `
        WITH latest AS (
          SELECT ticker, name, market, loanBalance, lendBalance, ratio, premiumRate, restriction
          FROM \`${BQ_PROJECT}.cavka.jsf_history\`
          WHERE date = DATE(@d) AND loanBalance IS NOT NULL
        ),
        prev AS (
          -- 5営業日前の残高 (直近6営業日のうち最も古い日)
          SELECT ticker, loanBalance AS prevLoan
          FROM (
            SELECT ticker, loanBalance,
                   ROW_NUMBER() OVER (PARTITION BY ticker ORDER BY date ASC) AS rn
            FROM \`${BQ_PROJECT}.cavka.jsf_history\`
            WHERE date <= DATE(@d) AND date > DATE_SUB(DATE(@d), INTERVAL 12 DAY)
          )
          WHERE rn = 1
        ),
        px AS (
          SELECT ticker, close, ret5dPct, turnover
          FROM \`${BQ_PROJECT}.cavka.daily_features\`
          WHERE date = (SELECT MAX(date) FROM \`${BQ_PROJECT}.cavka.daily_features\`)
        )
        SELECT l.ticker, l.name, l.market, l.loanBalance, l.lendBalance, l.ratio,
               l.premiumRate, l.restriction,
               p.prevLoan,
               SAFE_DIVIDE(l.loanBalance - p.prevLoan, p.prevLoan) * 100 AS loanChangePct,
               x.close, x.ret5dPct, x.turnover,
               l.loanBalance * x.close AS loanYen
        FROM latest l
        LEFT JOIN prev p USING (ticker)
        LEFT JOIN px x USING (ticker)
      `,
      params: { d: latest },
    });

    type R = {
      ticker: string; name: string; market: string;
      loanBalance: number; lendBalance: number | null; ratio: number | null;
      premiumRate: number | null; restriction: string | null;
      prevLoan: number | null; loanChangePct: number | null;
      close: number | null; ret5dPct: number | null; turnover: number | null;
      loanYen: number | null;
    };
    const all = (rows as R[]).filter((r) => (r.turnover ?? 0) >= 5e7);   // 流動性のある銘柄だけ

    const crowded = [...all]
      .filter((r) => (r.loanYen ?? 0) > 0)
      .sort((a, b) => (b.loanYen ?? 0) - (a.loanYen ?? 0))
      .slice(0, limit);

    // 踏み上げの形 = 買いも売りも実在したうえで【売りのほうが多い】こと。
    // 倍率0 (買い建てゼロ) は「売り長」ではなく単に買いが居ないだけなので除く。
    const squeeze = [...all]
      .filter((r) =>
        r.ratio != null && r.ratio < 1 &&
        (r.lendBalance ?? 0) >= 10000 && r.loanBalance >= 10000)
      .sort((a, b) => (a.ratio ?? 99) - (b.ratio ?? 99))
      .slice(0, limit);

    const surging = [...all]
      .filter((r) => (r.prevLoan ?? 0) > 10000 && (r.loanChangePct ?? 0) > 0)
      .sort((a, b) => (b.loanChangePct ?? 0) - (a.loanChangePct ?? 0))
      .slice(0, limit);

    return NextResponse.json({
      ok: true, date: latest, universe: all.length,
      crowded, squeeze, surging,
      note: "日証金の貸借残高 (制度信用のうち日証金を通る分)。記述であって予測ではありません。",
    });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
