/**
 * 🪓 株式分割・併合の「予定」— TDnet の開示一覧から拾い、PDF 本文から基準日と比率を抜く
 *
 * 2026-09-29 ユーザー要望「分割の予定(基準日)を事前にイベント地図へ載せてほしい」。
 * 立花のニュースは分割告知が見出しだけのフラッシュで本文が無く、基準日が取れない (実測)。
 * TDnet の日別一覧 (https://www.release.tdnet.info/inbs/I_list_NNN_YYYYMMDD.html) は
 * 素の HTML で、表題と PDF リンクが載る (1日 100件×数ページ、約1ヶ月分保持)。
 * PDF は unpdf でテキスト化し、「基準日 2026 年 11 月１日」「１株に付き２株」を正規表現で読む。
 *
 * 落ち日 = 基準日 (日曜等なら「実質的な基準日」) の前営業日。権利付最終日はその前営業日。
 * 例: キオクシア 基準日 9/30(水) → 落ち日 9/29(火)、権利付最終 9/28(月)。
 */

import { extractText, getDocumentProxy } from "unpdf";

export interface SplitSchedule {
  ticker: string;
  name: string;
  kind: "split" | "reverse";   // 分割 / 併合
  ratio: number;               // 新株数/旧株数 (2:1 分割 = 2, 1:10 併合 = 0.1)
  label: string;               // "1→2" / "10→1"
  announcedAt: string;         // YYYY-MM-DD (開示日)
  recordDate: string | null;   // 基準日 (実質的な基準日があればそちら)
  effectiveDate: string | null;// 効力発生日
  exDate: string | null;       // 落ち日 (基準日の前営業日) — 株価が新株数ベースになる日
  lastCumDate: string | null;  // 権利付最終日
  title: string;
  pdf: string;                 // TDnet の PDF URL
  parsedOk: boolean;           // 基準日と比率が両方読めたか
}

const UA = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" };
const TDNET = "https://www.release.tdnet.info/inbs/";

/** 東証の休場日 (土日以外)。年末年始 12/31-1/3 と祝日。翌年分は毎年末に足す */
const JPX_HOLIDAYS = new Set<string>([
  "2026-01-01", "2026-01-02", "2026-01-12", "2026-02-11", "2026-02-23", "2026-03-20", "2026-04-29",
  "2026-05-04", "2026-05-05", "2026-05-06", "2026-07-20", "2026-08-11", "2026-09-21", "2026-09-22", "2026-09-23",
  "2026-10-12", "2026-11-03", "2026-11-23", "2026-12-31",
  "2027-01-01", "2027-01-11", "2027-02-11", "2027-02-23", "2027-03-22", "2027-04-29",
  "2027-05-03", "2027-05-04", "2027-05-05", "2027-07-19", "2027-08-11", "2027-09-20", "2027-09-23",
  "2027-10-11", "2027-11-03", "2027-11-23", "2027-12-31",
]);

export function isJpxBusinessDay(ymd: string): boolean {
  const d = new Date(`${ymd}T00:00:00Z`);
  const wd = d.getUTCDay();
  if (wd === 0 || wd === 6) return false;
  return !JPX_HOLIDAYS.has(ymd);
}

export function prevBusinessDay(ymd: string, n = 1): string {
  let d = new Date(`${ymd}T00:00:00Z`);
  let left = n;
  while (left > 0) {
    d = new Date(d.getTime() - 86400000);
    if (isJpxBusinessDay(d.toISOString().slice(0, 10))) left--;
  }
  return d.toISOString().slice(0, 10);
}

/** 全角数字・空白を正規化 */
function normalize(s: string): string {
  return s
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[．]/g, ".")
    .replace(/[\s　]+/g, " ");
}

function ymd(y: string, m: string, d: string): string {
  return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
}

/** PDF 本文から 基準日・効力発生日・比率 を読む (純関数。テストしやすいよう文字列を受ける) */
export function parseSplitText(raw: string): Pick<SplitSchedule, "kind" | "ratio" | "label" | "recordDate" | "effectiveDate" | "parsedOk"> {
  const t = normalize(raw);
  const DATE = "(\\d{4}) ?年 ?(\\d{1,2}) ?月 ?(\\d{1,2}) ?日";

  // 基準日: 「基準日 2026 年 11 月 1 日」「2026 年 9 月 30 日（水）を基準日」
  let recordDate: string | null = null;
  const m1 = t.match(new RegExp(`基準日[（(）)予定 ]*[：:]? ?${DATE}`));
  const m2 = t.match(new RegExp(`${DATE} ?（?[月火水木金土日]?曜?日?）? ?を基準日`));
  const m = m1 ?? m2;
  if (m) recordDate = ymd(m[1], m[2], m[3]);
  // 「基準日が日曜日のため、実質的な基準日は 10 月 30 日（金）」→ こちらが本当の基準日
  const sub = t.match(new RegExp(`実質的な基準日は ?(?:(\\d{4}) ?年 ?)?(\\d{1,2}) ?月 ?(\\d{1,2}) ?日`));
  if (sub && recordDate) recordDate = ymd(sub[1] ?? recordDate.slice(0, 4), sub[2], sub[3]);

  let effectiveDate: string | null = null;
  const e = t.match(new RegExp(`効力発生日[（(）)予定 ]*[：:]? ?${DATE}`));
  if (e) effectiveDate = ymd(e[1], e[2], e[3]);

  // 比率: 「1 株につき、3 株の割合をもって分割」「1 株を 2 株に」「406,580 株を 1 株に併合」
  // 文単位で「分割/併合」を含む文だけを見る (買付価格や所有割合の「株」を拾わないため)。
  // 数字はカンマ入り (406,580) を許す。
  const NUM = "(\\d{1,3}(?:,\\d{3})+|\\d+(?:\\.\\d+)?)";
  const num = (s: string) => Number(s.replace(/,/g, ""));
  let ratio: number | null = null;
  const sentences = t.split(/[。]/).filter((s) => /分割|併合/.test(s) && /株/.test(s));
  const R1 = new RegExp(`${NUM} ?株 ?(?:に付き|につき|当たり|あたり|に対し|に対して)[、, ]*${NUM} ?株`);
  const R2 = new RegExp(`${NUM} ?株 ?を[、, ]*${NUM} ?株 ?に`);
  for (const s of sentences) {
    const r = s.match(R1) ?? s.match(R2);
    if (!r) continue;
    const a = num(r[1]), b = num(r[2]);
    if (a > 0 && b > 0 && a !== b) { ratio = b / a; break; }
  }
  const isReverse = /株式併合/.test(t) && !/株式分割/.test(t.slice(0, 400));
  const kind: "split" | "reverse" = ratio !== null ? (ratio < 1 ? "reverse" : "split") : isReverse ? "reverse" : "split";
  // 「406,580株を1株に併合」= TOB 後のスクイーズアウト (上場廃止)。投資家の日程としては扱わない
  const squeezeOut = ratio !== null && ratio < 1 / 50;
  const label = ratio === null ? "?" : ratio >= 1 ? `1→${Number(ratio.toFixed(3))}` : `${Number((1 / ratio).toFixed(3))}→1`;
  return { kind, ratio: ratio ?? 0, label, recordDate, effectiveDate, parsedOk: ratio !== null && recordDate !== null && !squeezeOut };
}

export interface TdnetRow { time: string; ticker: string; name: string; title: string; pdf: string }

/** TDnet の日別一覧 (全ページ) から 株式分割/株式併合 の行を返す。ymd = YYYYMMDD */
export async function scanTdnetForSplits(ymdCompact: string): Promise<TdnetRow[]> {
  const out: TdnetRow[] = [];
  for (let p = 1; p <= 12; p++) {
    const url = `${TDNET}I_list_${String(p).padStart(3, "0")}_${ymdCompact}.html`;
    const res = await fetch(url, { headers: UA, cache: "no-store" });
    if (!res.ok) break;
    const html = await res.text();
    const rows = html.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) ?? [];
    if (rows.length < 3) break;
    for (const row of rows) {
      if (!/株式分割|株式併合/.test(row)) continue;
      const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1].replace(/<[^>]+>/g, "").trim());
      const pdf = row.match(/href="([^"]+\.pdf)"/)?.[1] ?? "";
      if (cells.length < 4 || !pdf) continue;
      const code = cells[1].replace(/\D/g, "").slice(0, 4);
      const codeRaw = cells[1].trim();
      // TDnet のコードは5桁 (末尾0)。英字入り (285A0) は末尾の0を落とす
      const ticker = /^\d{4}[A-Z]0$/.test(codeRaw) ? codeRaw.slice(0, 4) : code;
      const title = cells[3];
      // 取消・変更のお知らせや、他社の分割に関する言及は除く
      if (/取消|取り消し|中止/.test(title)) continue;
      out.push({ time: cells[0], ticker, name: cells[2], title, pdf: pdf.startsWith("http") ? pdf : `${TDNET}${pdf}` });
    }
  }
  return out;
}

export async function parseSplitPdf(url: string): Promise<ReturnType<typeof parseSplitText> | null> {
  const res = await fetch(url, { headers: UA, cache: "no-store" });
  if (!res.ok) return null;
  const buf = new Uint8Array(await res.arrayBuffer());
  const pdf = await getDocumentProxy(buf);
  const { text } = await extractText(pdf, { mergePages: true });
  return parseSplitText(String(text));
}

/** 開示日 (YYYYMMDD) の分割告知をすべて解析して予定に組み立てる */
export async function buildSchedulesForDay(ymdCompact: string): Promise<SplitSchedule[]> {
  const rows = await scanTdnetForSplits(ymdCompact);
  const announcedAt = `${ymdCompact.slice(0, 4)}-${ymdCompact.slice(4, 6)}-${ymdCompact.slice(6, 8)}`;
  const out: SplitSchedule[] = [];
  for (const r of rows) {
    try {
      const parsed = await parseSplitPdf(r.pdf);
      if (!parsed) continue;
      const exDate = parsed.recordDate ? prevBusinessDay(parsed.recordDate, 1) : null;
      out.push({
        ticker: r.ticker, name: r.name, announcedAt, title: r.title, pdf: r.pdf,
        ...parsed,
        exDate, lastCumDate: exDate ? prevBusinessDay(exDate, 1) : null,
      });
    } catch (e) {
      console.error(`[split-schedule] PDF 解析失敗 ${r.ticker} ${r.title}:`, e);
    }
  }
  return out;
}
