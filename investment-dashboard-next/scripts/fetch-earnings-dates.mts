/**
 * 📅 決算発表日の収集 — PEAD検定の「正解データ」を作る
 *
 *   npx tsx scripts/fetch-earnings-dates.mts [maxTickers]
 *
 * ⚠ 実測で判明した重要な事実 (2026-08-13):
 *   earningsHistory の `quarter` は【発表日ではなく四半期の末日】(2025-06-30 等)。
 *   日本企業は期末の30〜50日後に発表するため、そのままでは発表日として使えない。
 *
 * だが epsActual / epsEstimate / surprisePercent が付いてくるのが本命の価値。
 * 発表日は次の手順で特定できる (verify-pead.mts 側で実施):
 *   四半期末 +20〜+70営業日の窓で【出来高比が最大の日】= 発表日とみなす。
 *   出来高比が2倍未満なら特定失敗として捨てる。
 * これで「本物のサプライズ率」×「特定した発表日」が揃い、PEADを正面から検定できる。
 *
 * 取得できるのは直近4四半期ぶん (約1年)。定期実行で年々厚くなる (追記式)。
 *
 * 出力: BQ cavka.earnings_dates (date=四半期末日, ticker, epsActual, epsEstimate, surprisePct)
 */

import { writeFileSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BigQuery } from "@google-cloud/bigquery";

const BQ_KEY = "C:/Users/matsunaga/Documents/key/booking-data-388605@appspot.gserviceaccount.com/booking-data-388605-ec9e7af2c0e1.json";
const BQ_PROJECT = "booking-data-388605";
const bq = new BigQuery({ projectId: BQ_PROJECT, keyFilename: BQ_KEY });

const MAX_TICKERS = Number(process.argv[2] ?? 1500);
const CONCURRENCY = 6;

const YF_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Accept: "application/json,text/plain,*/*",
  "Accept-Language": "ja,en-US;q=0.9,en;q=0.8",
};

// ── crumb 認証 (src/lib/yahoo-finance.ts と同じ手順) ──
let auth: { cookie: string; crumb: string } | null = null;
async function getAuth() {
  if (auth) return auth;
  try {
    const consent = await fetch("https://fc.yahoo.com", { headers: YF_HEADERS, redirect: "manual" });
    const cookie = (consent.headers.get("set-cookie") ?? "").match(/A3=[^;]+/)?.[0] ?? "";
    const crumbRes = await fetch("https://query2.finance.yahoo.com/v1/test/getcrumb", {
      headers: { ...YF_HEADERS, Cookie: cookie },
    });
    const crumb = (await crumbRes.text()).trim();
    auth = crumb && !crumb.includes("Unauthorized") ? { cookie, crumb } : { cookie, crumb: "" };
  } catch { auth = { cookie: "", crumb: "" }; }
  return auth;
}

const raw = (v: unknown): number | null => {
  if (typeof v === "number") return v;
  if (v && typeof v === "object" && "raw" in (v as Record<string, unknown>)) {
    const r = (v as { raw: unknown }).raw;
    return typeof r === "number" ? r : null;
  }
  return null;
};

interface EarnRow { date: string; ticker: string; epsActual: number | null; epsEstimate: number | null; surprisePct: number | null }

async function fetchEarnings(ticker: string): Promise<EarnRow[]> {
  const a = await getAuth();
  const params = new URLSearchParams({ modules: "earningsHistory" });
  if (a.crumb) params.set("crumb", a.crumb);
  const url = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${ticker}.T?${params}`;
  try {
    const res = await fetch(url, { headers: { ...YF_HEADERS, ...(a.cookie ? { Cookie: a.cookie } : {}) } });
    if (!res.ok) return [];
    const j = await res.json();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const hist = (j?.quoteSummary?.result?.[0]?.earningsHistory?.history ?? []) as any[];
    const out: EarnRow[] = [];
    for (const h of hist) {
      // date に入るのは【四半期末日】。発表日は verify-pead 側で出来高から特定する。
      const ts = raw(h?.quarter);
      if (ts == null) continue;
      out.push({
        date: new Date(ts * 1000).toISOString().slice(0, 10),
        ticker,
        epsActual: raw(h?.epsActual),
        epsEstimate: raw(h?.epsEstimate),
        surprisePct: raw(h?.surprisePercent),
      });
    }
    return out;
  } catch { return []; }
}

// ── 対象銘柄 (流動性のあるもの) ──
const [uRows] = await bq.query(`
  SELECT ticker
  FROM \`${BQ_PROJECT}.cavka.daily_features\`
  WHERE date >= DATE_SUB(CURRENT_DATE('Asia/Tokyo'), INTERVAL 400 DAY)
  GROUP BY ticker
  HAVING COUNT(*) >= 200 AND APPROX_QUANTILES(turnover, 100)[OFFSET(50)] >= 5e7
  ORDER BY APPROX_QUANTILES(turnover, 100)[OFFSET(50)] DESC
  LIMIT ${MAX_TICKERS}
`);
const tickers = (uRows as { ticker: string }[]).map((r) => r.ticker);
console.log(`📅 決算日の収集: 対象 ${tickers.length}銘柄`);

const rows: EarnRow[] = [];
let done = 0, withData = 0;
for (let i = 0; i < tickers.length; i += CONCURRENCY) {
  const chunk = tickers.slice(i, i + CONCURRENCY);
  const got = await Promise.all(chunk.map(fetchEarnings));
  for (const g of got) { if (g.length) withData++; rows.push(...g); }
  done += chunk.length;
  if (done % 120 === 0) process.stdout.write(`\r  ${done}/${tickers.length} 銘柄 (取得済 ${rows.length}件)   `);
}
console.log(`\r  完了: ${done}銘柄中 ${withData}銘柄で取得、計 ${rows.length}件の決算イベント        `);
if (rows.length === 0) { console.log("⚠ 1件も取れませんでした"); process.exit(1); }

const dates = rows.map((r) => r.date).sort();
console.log(`  期間: ${dates[0]} 〜 ${dates[dates.length - 1]}`);

// ── BQ 保存 (同じ (date,ticker) は入れ直す) ──
const schema = [
  { name: "date", type: "DATE" }, { name: "ticker", type: "STRING" },
  { name: "epsActual", type: "FLOAT" }, { name: "epsEstimate", type: "FLOAT" },
  { name: "surprisePct", type: "FLOAT" },
];
const [exists] = await bq.dataset("cavka").table("earnings_dates").exists();
if (exists) {
  await bq.query(`DELETE FROM \`${BQ_PROJECT}.cavka.earnings_dates\` WHERE date >= DATE('${dates[0]}')`);
}
const tmp = join(tmpdir(), `earnings-${Date.now()}.ndjson`);
writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join("\n"), "utf-8");
try {
  await bq.dataset("cavka").table("earnings_dates").load(tmp, {
    sourceFormat: "NEWLINE_DELIMITED_JSON",
    writeDisposition: "WRITE_APPEND",
    createDisposition: "CREATE_IF_NEEDED",
    schema: { fields: schema },
    timePartitioning: { type: "DAY", field: "date" },
  });
} finally { try { unlinkSync(tmp); } catch {} }
console.log(`✅ BQ cavka.earnings_dates に ${rows.length}件を保存`);
