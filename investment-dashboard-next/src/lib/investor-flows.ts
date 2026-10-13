/**
 * 🌊 投資部門別売買状況 (JPX週次 .xls) のパーサー
 *
 * 出所: https://www.jpx.co.jp/markets/statistics-equities/investor-type/
 * 「海外投資家・個人・法人 (投信/事業法人/信託銀行…)・証券会社」が週ごとに
 * いくら売り・いくら買ったか。日本市場で最も由緒ある需給データ。
 *
 * ファイル構造 (2026-08-29 に実物で確認):
 *  - シート4枚: TSE Prime / TSE Standard / TSE Growth / Tokyo & Nagoya
 *  - 1ファイルに【2週分】(前週と当週) が横に並ぶ。週の範囲は "08/10～08/14" 形式
 *  - カテゴリは 売り/買い/合計 の3行組。金額はカンマ入り文字列
 *  - 差引き(Balance)は大きい側の行に印字される罠があるため【パースしない】。
 *    balance = purchases - sales を自分で計算する (印字位置に依存しない)
 *  - 年はタイトル行 (「2026年8月第3週」) から取る。前週が年をまたぐ場合は -1年
 *
 * cron (/api/cron/investor-flows) と backfill (scripts/backfill-investor-flows.mts)
 * の両方がこの1つの実装を使う。
 */

import * as XLSX from "xlsx";

export interface FlowRow {
  weekStart: string;   // YYYY-MM-DD (月曜)
  weekEnd: string;     // YYYY-MM-DD (金曜)
  section: string;     // prime | standard | growth | tokyo_nagoya
  category: string;    // foreigners | individuals | ...
  sales: number;       // 売り金額 (円)
  purchases: number;   // 買い金額 (円)
  balance: number;     // 買い - 売り (プラス = 買い越し)
  sourceFile: string;
}

export const FLOW_SCHEMA = [
  { name: "weekStart", type: "DATE" }, { name: "weekEnd", type: "DATE" },
  { name: "section", type: "STRING" }, { name: "category", type: "STRING" },
  { name: "sales", type: "INTEGER" }, { name: "purchases", type: "INTEGER" },
  { name: "balance", type: "INTEGER" }, { name: "sourceFile", type: "STRING" },
];

const SECTIONS: Record<string, string> = {
  "TSE Prime": "prime",
  "TSE Standard": "standard",
  "TSE Growth": "growth",
  "Tokyo & Nagoya": "tokyo_nagoya",
  // 市場再編前 (〜2022/4) のシート名 (2019年の実ファイルで確認: TSE 1st / TSE 2nd / TSE Mothers / TSE JASDAQ)
  // 一部→prime, 二部→standard, マザーズ→growth に接木する (連続性のための慣例的な対応)
  "TSE 1st": "prime",
  "TSE 2nd": "standard",
  "TSE Mothers": "growth",
  "TSE JASDAQ": "jasdaq",
};

/** 全角スペース含む空白を除去 */
const norm = (v: unknown): string => String(v ?? "").replace(/[\s　]/g, "");

const CATEGORIES: [string, string][] = [
  ["自己計", "proprietary"],
  ["委託計", "brokerage"],
  ["総計", "total"],
  ["法人", "institutions"],
  ["個人", "individuals"],
  ["海外投資家", "foreigners"],
  ["証券会社", "securities_cos"],
  ["投資信託", "investment_trusts"],
  ["事業法人", "business_cos"],
  ["その他法人等", "other_cos"],
  ["生保・損保", "insurance"],
  ["都銀・地銀等", "city_regional_banks"],
  ["信託銀行", "trust_banks"],
  ["その他金融機関", "other_financials"],
];

const money = (v: unknown): number | null => {
  const s = String(v ?? "").replace(/,/g, "").trim();
  if (!/^-?\d{3,}$/.test(s)) return null;   // 3桁未満は比率などの誤検出とみなす
  const n = Number(s);
  return isFinite(n) ? n : null;
};

const pad = (n: number) => String(n).padStart(2, "0");

export function parseInvestorXls(buf: Buffer | Uint8Array, sourceFile: string): FlowRow[] {
  const wb = XLSX.read(buf, { type: "buffer" });
  const out: FlowRow[] = [];

  for (const sheetName of wb.SheetNames) {
    const section = SECTIONS[sheetName.trim()];
    if (!section) continue;
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, raw: true }) as unknown[][];

    // 年: タイトル行「2026年8月第3週」
    let year: number | null = null, titleMonth: number | null = null;
    for (let i = 0; i < Math.min(rows.length, 8); i++) {
      const joined = (rows[i] ?? []).map((c) => String(c ?? "")).join(" ");
      const m = joined.match(/(\d{4})年(\d{1,2})月/);
      if (m) { year = Number(m[1]); titleMonth = Number(m[2]); break; }
    }
    if (!year) continue;

    // 週の範囲行: "08/10～08/14" が入っているセルの列位置を拾う
    interface Week { col: number; start: string; end: string }
    let weeks: Week[] = [];
    for (let i = 0; i < Math.min(rows.length, 15); i++) {
      const r = rows[i] ?? [];
      const found: Week[] = [];
      for (let c = 0; c < r.length; c++) {
        const cell = String(r[c] ?? "");
        // タイトル行の "( 8/17 - 8/21 )" を誤検出しない: 範囲行は全角チルダ区切り
        if (!/[～~]/.test(cell)) continue;
        const m = cell.match(/(\d{1,2})\/(\d{1,2})\s*[～~]\s*(\d{1,2})\/(\d{1,2})/);
        if (m) {
          const [m1, d1, m2, d2] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
          // 当週の年はタイトル、前週は月が大きく巻き戻る場合のみ前年
          let y1 = year, y2 = year;
          if (titleMonth != null) {
            if (m2 > titleMonth + 6) y2 = year - 1;
            if (m1 > titleMonth + 6) y1 = year - 1;
          }
          if (m1 > m2) y1 = y2 - (m1 > m2 && m2 <= 1 ? 0 : 0); // 週内で年をまたぐことは無い前提
          found.push({ col: c, start: `${y1}-${pad(m1)}-${pad(d1)}`, end: `${y2}-${pad(m2)}-${pad(d2)}` });
        }
      }
      if (found.length > 0) { weeks = found; break; }
    }
    if (weeks.length === 0) continue;

    // カテゴリ行 → 売り(その行) / 買い(次の行)。各週の列範囲 [col, col+3] で最初の金額セル
    for (const [label, key] of CATEGORIES) {
      for (let i = 0; i < rows.length - 1; i++) {
        const c0 = norm(rows[i]?.[0]);
        if (c0 !== label) continue;
        const isSales = norm(rows[i]?.[1]) === "売り" || norm(rows[i]?.[2]).toLowerCase() === "sales";
        if (!isSales) continue;
        for (const w of weeks) {
          let sales: number | null = null, purchases: number | null = null;
          for (let c = w.col; c <= w.col + 3; c++) {
            if (sales == null) sales = money(rows[i]?.[c]);
            if (purchases == null) purchases = money(rows[i + 1]?.[c]);
            if (sales != null && purchases != null) break;
          }
          if (sales == null || purchases == null) continue;
          // ⚠ ファイルの単位は【千円】(2026-08-29 実測: 海外投資家の週間売買が
          //   26兆円規模になる値で整合)。円に揃えて保存する。
          out.push({
            weekStart: w.start, weekEnd: w.end, section, category: key,
            sales: sales * 1000, purchases: purchases * 1000,
            balance: (purchases - sales) * 1000, sourceFile,
          });
        }
        break;   // 同ラベルの2度目 (無いはず) は拾わない
      }
    }
  }
  return out;
}

/**
 * 2026年9月〜の新形式 (stock_1_w_YYYYMMDD_YYYYMMDD.xlsx) のパーサー。
 *
 * 2026-10-13 判明: JPX が9月第3週から公表形式を変え、旧 stock_val_1_*.xls が出なくなった
 * (cron は旧ファイル名しか探さず、8/21 以降のデータが入っていなかった)。
 *
 * 新形式 (実物で確認):
 *  - シート1枚・1ファイル1週。週はファイル名から取る (2日しかない祝日週もある)
 *  - 行: 市場ごとに 株数 / 金額 の2行。市場は 東証プライム / スタンダード / グロース / 二市場
 *  - 列: 区分ごとに 売・買・差引・合計 の4列。単位は千円
 *  - 旧形式より細かい: 自己と個人は 現金/信用 に、海外投資家は 法人/個人 に分かれている
 *  - 旧形式の合計系 (自己計・委託計・総計・法人計・個人・海外投資家) は列を足して作る。
 *    旧ファイル (9月第2週) で 法人計 = 投信+事業法人+その他法人+金融機関、
 *    委託計 = 法人+個人+海外投資家+証券会社 が一致することを確認済み
 */
const NEW_COLS: [number, string][] = [
  [3, "proprietary_cash"], [7, "proprietary_margin"],
  [11, "individuals_cash"], [15, "individuals_margin"],
  [19, "foreigners_institutions"], [23, "foreigners_individuals"],
  [27, "securities_cos"],
  [31, "investment_trusts"], [35, "business_cos"], [39, "other_cos"],
  [43, "insurance"], [47, "city_regional_banks"], [51, "trust_banks"], [55, "other_financials"],
];
const NEW_SECTIONS: [RegExp, string][] = [
  [/プライム|Prime/, "prime"], [/スタンダード|Standard/, "standard"],
  [/グロース|Growth/, "growth"], [/二市場|Tokyo\s*&\s*Nagoya/, "tokyo_nagoya"],
];

export function parseInvestorXlsxWeekly(buf: Buffer | Uint8Array, sourceFile: string): FlowRow[] {
  const m = sourceFile.match(/(\d{4})(\d{2})(\d{2})_(\d{4})(\d{2})(\d{2})/);
  if (!m) return [];
  const weekStart = `${m[1]}-${m[2]}-${m[3]}`, weekEnd = `${m[4]}-${m[5]}-${m[6]}`;
  const wb = XLSX.read(buf, { type: "buffer" });
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true }) as unknown[][];
  const num = (v: unknown): number | null => {
    if (typeof v === "number" && isFinite(v)) return v;
    const s = String(v ?? "").replace(/,/g, "").trim();
    return /^-?\d+$/.test(s) ? Number(s) : null;
  };
  const out: FlowRow[] = [];
  let section: string | null = null;
  for (const r of rows) {
    const label = String(r?.[1] ?? "");
    if (label.trim()) section = NEW_SECTIONS.find(([re]) => re.test(label))?.[1] ?? null;
    if (!section || !/金額|Value/.test(String(r?.[2] ?? ""))) continue;   // 株数の行は使わない
    const v: Record<string, { s: number; p: number }> = {};
    for (const [col, key] of NEW_COLS) {
      const s = num(r[col]), p = num(r[col + 1]);
      if (s == null || p == null) continue;
      v[key] = { s, p };
    }
    if (!v.foreigners_institutions || !v.individuals_cash) continue;
    const sum = (...keys: string[]) => keys.reduce((a, k) => ({ s: a.s + (v[k]?.s ?? 0), p: a.p + (v[k]?.p ?? 0) }), { s: 0, p: 0 });
    v.proprietary = sum("proprietary_cash", "proprietary_margin");
    v.individuals = sum("individuals_cash", "individuals_margin");
    v.foreigners = sum("foreigners_institutions", "foreigners_individuals");
    v.institutions = sum("investment_trusts", "business_cos", "other_cos", "insurance", "city_regional_banks", "trust_banks", "other_financials");
    v.brokerage = { s: v.institutions.s + v.individuals.s + v.foreigners.s + v.securities_cos.s, p: v.institutions.p + v.individuals.p + v.foreigners.p + v.securities_cos.p };
    v.total = { s: v.proprietary.s + v.brokerage.s, p: v.proprietary.p + v.brokerage.p };
    for (const [category, { s, p }] of Object.entries(v)) {
      out.push({ weekStart, weekEnd, section, category, sales: s * 1000, purchases: p * 1000, balance: (p - s) * 1000, sourceFile });
    }
  }
  return out;
}

/** (weekEnd, section, category) で重複排除。後から来たファイルを優先 */
export function dedupeFlows(rows: FlowRow[]): FlowRow[] {
  const map = new Map<string, FlowRow>();
  for (const r of rows) map.set(`${r.weekEnd}|${r.section}|${r.category}`, r);
  return [...map.values()];
}
