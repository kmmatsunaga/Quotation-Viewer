import { NextRequest, NextResponse } from "next/server";
import { BigQuery } from "@google-cloud/bigquery";
import { Readable } from "stream";
import { parseJsfCsv, JSF_SCHEMA } from "@/lib/jsf-balance";

/**
 * GET /api/cron/jsf-balance — 🏦 日証金 貸借取引残高の日次取り込み
 *
 * 日本証券金融が公開する全銘柄の日次CSV (約4,700銘柄) を BQ に積む。
 * これは【個人の信用建玉を測れる唯一の無料・全銘柄・日次データ】。
 *
 * ⚠ 配布されるのは当日分のスナップショット1枚だけで、日付付きURLは存在しない
 *   (2026-08-13 に各種パターンを検証済み)。つまり【毎日走らせないと過去は
 *   永久に手に入らない】。この cron を止めることは、データを捨てることと同じ。
 *
 * 実行: 毎日 JST 20:00 (確報が出そろう時間帯。速報しか無い日も冪等に上書きされる)
 * 冪等: 同じ申込日は削除してから入れ直すので、何度走っても壊れない。
 */

const CRON_SECRET = process.env.CRON_SECRET;
const BQ_PROJECT = "booking-data-388605";
const BQ_DATASET = "cavka";
const TABLE = "jsf_balance";
const CSV_URL = "https://www.taisyaku.jp/data/zandaka.csv";

export const maxDuration = 120;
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

  try {
    const res = await fetch(CSV_URL, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; CavkaResearch/1.0)" },
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      return NextResponse.json({ ok: false, error: `CSV取得失敗: ${res.status}` }, { status: 502 });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const rows = parseJsfCsv(buf);
    if (rows.length === 0) {
      return NextResponse.json({ ok: false, error: "解析結果が0行 (CSVの形式が変わった可能性)" }, { status: 500 });
    }

    const dates = [...new Set(rows.map((r) => r.date))];
    const withBalance = rows.filter((r) => (r.loanBalance ?? 0) > 0 || (r.lendBalance ?? 0) > 0).length;

    if (dry) {
      const top = [...rows].sort((a, b) => (b.loanBalanceYen ?? 0) - (a.loanBalanceYen ?? 0)).slice(0, 5);
      return NextResponse.json({
        ok: true, dry: true, dates, rows: rows.length, withBalance,
        top: top.map((t) => ({ ticker: t.ticker, name: t.name, loanYen: t.loanBalanceYen, ratio: t.ratio })),
      });
    }

    const bq = getBq();
    const table = bq.dataset(BQ_DATASET).table(TABLE);
    const [exists] = await table.exists();
    if (exists) {
      for (const d of dates) {
        await bq.query(`DELETE FROM \`${BQ_PROJECT}.${BQ_DATASET}.${TABLE}\` WHERE date = DATE('${d}')`);
      }
    }
    // ストリーミングINSERTはDDL直後にスキーマ伝播で落ちる事故があったため load ジョブを使う
    const ndjson = rows.map((r) => JSON.stringify(r)).join("\n");
    await new Promise<void>((resolve, reject) => {
      Readable.from([ndjson])
        .pipe(table.createWriteStream({
          sourceFormat: "NEWLINE_DELIMITED_JSON",
          writeDisposition: "WRITE_APPEND",
          createDisposition: "CREATE_IF_NEEDED",
          schema: { fields: JSF_SCHEMA },
          timePartitioning: { type: "DAY", field: "date" },
        }))
        .on("job", () => {})
        .on("error", reject)
        .on("complete", () => resolve());
    });

    return NextResponse.json({ ok: true, dates, rows: rows.length, withBalance });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
