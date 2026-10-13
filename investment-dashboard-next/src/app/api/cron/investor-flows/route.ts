import { NextRequest, NextResponse } from "next/server";
import { BigQuery } from "@google-cloud/bigquery";
import { Readable } from "stream";
import { parseInvestorXls, parseInvestorXlsxWeekly, dedupeFlows, FLOW_SCHEMA } from "@/lib/investor-flows";

/**
 * GET /api/cron/investor-flows — 🌊 投資部門別売買状況の週次取り込み
 *
 * JPXは毎週木曜夕方に前週分を公表する。サイトに残るのは直近6週分だけで、
 * 過去は消える (Waybackから復元した経緯は scripts/backfill-investor-flows.mts 参照)。
 * つまりこの cron を止めることはデータを捨てることと同じ (日証金と同型)。
 *
 * 実行: 毎週金曜 JST 07:00。直近6ファイル全部を取り込む (冪等・欠測自己修復)。
 */

const CRON_SECRET = process.env.CRON_SECRET;
const BQ_PROJECT = "booking-data-388605";
const P = `${BQ_PROJECT}.cavka`;
const INDEX = "https://www.jpx.co.jp/markets/statistics-equities/investor-type/index.html";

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
  const apiKey = req.headers.get("x-api-key");
  const authed = (CRON_SECRET && authHeader === `Bearer ${CRON_SECRET}`) || (process.env.MCP_API_KEY && apiKey === process.env.MCP_API_KEY);
  if (!dry && CRON_SECRET && !authed) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const res = await fetch(INDEX, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) return NextResponse.json({ ok: false, error: `index ${res.status}` }, { status: 502 });
    const html = await res.text();
    // 旧形式 (〜2026/9第2週): stock_val_1_YYMMWW.xls (2週分・4シート)
    // 新形式 (2026/9第3週〜): stock_1_w_YYYYMMDD_YYYYMMDD.xlsx (1週・1シート)。テンプレート (YYYYMMDD の文字) は除外
    const oldLinks = [...html.matchAll(/href="([^"]*stock_val_1_(\d{6})\.xls)"/g)].map((m) => m[1]);
    const newLinks = [...html.matchAll(/href="([^"]*stock_1_w_\d{8}_\d{8}\.xlsx)"/g)].map((m) => m[1]);
    const links = [...oldLinks, ...newLinks];
    if (links.length === 0) {
      return NextResponse.json({ ok: false, error: "週次ファイルが見つからない (ページ構造が変わった可能性)" }, { status: 500 });
    }

    const all = [];
    for (const path of links) {
      const url = `https://www.jpx.co.jp${path}`;
      const f = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(30_000) });
      if (!f.ok) continue;
      const name = path.split("/").pop() ?? path;
      const buf = Buffer.from(await f.arrayBuffer());
      all.push(...(name.endsWith(".xlsx") ? parseInvestorXlsxWeekly(buf, name) : parseInvestorXls(buf, name)));
      await new Promise((r) => setTimeout(r, 300));
    }
    const rows = dedupeFlows(all);
    if (rows.length === 0) return NextResponse.json({ ok: false, error: "パース結果0行" }, { status: 500 });
    const weeks = [...new Set(rows.map((r) => r.weekEnd))].sort();

    if (dry) return NextResponse.json({ ok: true, dry: true, files: links.length, oldFiles: oldLinks.length, newFiles: newLinks.length, rows: rows.length, weeks });

    const bq = getBq();
    const [exists] = await bq.dataset("cavka").table("investor_flows").exists();
    if (exists) {
      await bq.query({
        location: "asia-northeast1",
        query: `DELETE FROM \`${P}.investor_flows\` WHERE weekEnd IN UNNEST(@w)`,
        params: { w: weeks },
        types: { w: ["DATE"] },
      });
    }
    const ndjson = rows.map((r) => JSON.stringify(r)).join("\n");
    const table = bq.dataset("cavka").table("investor_flows");
    await new Promise<void>((resolve, reject) => {
      Readable.from([ndjson]).pipe(table.createWriteStream({
        sourceFormat: "NEWLINE_DELIMITED_JSON",
        writeDisposition: "WRITE_APPEND", createDisposition: "CREATE_IF_NEEDED",
        schema: { fields: FLOW_SCHEMA },
        timePartitioning: { type: "DAY", field: "weekEnd" },
      })).on("error", reject).on("complete", () => resolve());
    });

    return NextResponse.json({ ok: true, files: links.length, rows: rows.length, weeks });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
