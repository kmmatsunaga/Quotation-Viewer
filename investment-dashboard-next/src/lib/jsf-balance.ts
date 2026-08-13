/**
 * 🏦 日証金 貸借取引残高 CSV のパーサー
 *
 * 出所: https://www.taisyaku.jp/data/zandaka.csv (Shift-JIS / 約4,700銘柄 / 日次)
 *
 * これは【信用取引残高そのものではなく、制度信用のうち日証金を通る貸借取引の残高】。
 * 個人の建玉全体の一部だが、全銘柄・日次・無料で取れるのはこれだけ。
 *
 * ローカルスクリプト (scripts/fetch-jsf-balance.mts) と cron
 * (/api/cron/jsf-balance) の両方がこの1つの実装を使う。
 * 検定と本番で解釈がズレないようにするための共有点。
 */

export interface JsfRow {
  date: string;                    // 申込日 (観測日)
  settleDate: string | null;       // 決済日
  ticker: string;
  name: string;
  exchange: string;                // 取引所区分名
  report: string;                  // 速報 / 確報
  loanNew: number | null;          // 融資新規株数 (買い方の新規建て)
  loanRepay: number | null;        // 融資返済株数
  loanBalance: number | null;      // 融資残高株数 ← 買い方の建玉
  lendNew: number | null;          // 貸株新規株数 (売り方の新規建て)
  lendRepay: number | null;
  lendBalance: number | null;      // 貸株残高株数 ← 売り方の建玉
  netBalance: number | null;       // 差引残高株数
  loanBalanceYen: number | null;
  lendBalanceYen: number | null;
  netBalanceYen: number | null;
  turnoverDays: number | null;     // 総合回転日数
  /** 貸借倍率 = 融資残 ÷ 貸株残。1未満は売り長 (踏み上げ候補)、極端に大きいと買い一辺倒 */
  ratio: number | null;
}

export const JSF_SCHEMA = [
  { name: "date", type: "DATE" }, { name: "settleDate", type: "DATE" },
  { name: "ticker", type: "STRING" }, { name: "name", type: "STRING" },
  { name: "exchange", type: "STRING" }, { name: "report", type: "STRING" },
  { name: "loanNew", type: "INTEGER" }, { name: "loanRepay", type: "INTEGER" }, { name: "loanBalance", type: "INTEGER" },
  { name: "lendNew", type: "INTEGER" }, { name: "lendRepay", type: "INTEGER" }, { name: "lendBalance", type: "INTEGER" },
  { name: "netBalance", type: "INTEGER" },
  { name: "loanBalanceYen", type: "INTEGER" }, { name: "lendBalanceYen", type: "INTEGER" }, { name: "netBalanceYen", type: "INTEGER" },
  { name: "turnoverDays", type: "FLOAT" }, { name: "ratio", type: "FLOAT" },
];

/** "a","b",1,2 形式の1行を分解する (引用符つき/なし混在) */
export function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "", inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if (c === "," && !inQ) { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

const num = (s: string | undefined): number | null => {
  if (s == null) return null;
  const t = s.replace(/[",\s]/g, "");
  if (t === "" || t === "-") return null;
  const v = Number(t);
  return isFinite(v) ? v : null;
};

/** "2026/08/12" → "2026-08-12" */
const toIso = (s: string): string | null => {
  const m = s.match(/(\d{4})\/(\d{1,2})\/(\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : null;
};

const clean = (s: string | undefined) => (s ?? "").replace(/"/g, "").trim();

/**
 * Shift-JIS の CSV バッファを行に変換する。
 * 列は名前で引く (位置で引くと列が増減したとき静かに壊れるため)。
 * 必要な列が欠けていたら例外を投げる — 黙って0行を返さない。
 */
export function parseJsfCsv(buf: Buffer | Uint8Array): JsfRow[] {
  const text = new TextDecoder("shift_jis").decode(buf);
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];

  const header = parseCsvLine(lines[0]).map((h) => h.replace(/"/g, ""));
  const col = (name: string) => header.findIndex((h) => h === name);
  const IDX = {
    applyDate: col("申込日"), settleDate: col("決済日"),
    ticker: col("銘柄コード"), name: col("銘柄名"),
    exchange: col("取引所区分名"), report: col("速報／確報"),
    loanNew: col("融資新規株数"), loanRepay: col("融資返済株数"), loanBal: col("融資残高株数"),
    lendNew: col("貸株新規株数"), lendRepay: col("貸株返済株数"), lendBal: col("貸株残高株数"),
    netBal: col("差引残高株数"),
    loanBalYen: col("融資残高金額"), lendBalYen: col("貸株残高金額"), netBalYen: col("差引残高金額"),
    turnDays: col("総合回転日数"),
  };
  const missing = Object.entries(IDX).filter(([, v]) => v < 0).map(([k]) => k);
  if (missing.length) throw new Error(`日証金CSVの列が見つかりません: ${missing.join(", ")}`);

  const rows: JsfRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const f = parseCsvLine(lines[i]);
    const date = toIso(f[IDX.applyDate] ?? "");
    const ticker = clean(f[IDX.ticker]);
    if (!date || !ticker) continue;
    const loanBalance = num(f[IDX.loanBal]);
    const lendBalance = num(f[IDX.lendBal]);
    rows.push({
      date, settleDate: toIso(f[IDX.settleDate] ?? ""), ticker,
      name: clean(f[IDX.name]), exchange: clean(f[IDX.exchange]), report: clean(f[IDX.report]),
      loanNew: num(f[IDX.loanNew]), loanRepay: num(f[IDX.loanRepay]), loanBalance,
      lendNew: num(f[IDX.lendNew]), lendRepay: num(f[IDX.lendRepay]), lendBalance,
      netBalance: num(f[IDX.netBal]),
      loanBalanceYen: num(f[IDX.loanBalYen]), lendBalanceYen: num(f[IDX.lendBalYen]),
      netBalanceYen: num(f[IDX.netBalYen]),
      turnoverDays: num(f[IDX.turnDays]),
      ratio: loanBalance != null && lendBalance != null && lendBalance > 0
        ? Math.round((loanBalance / lendBalance) * 100) / 100 : null,
    });
  }
  return rows;
}
