/**
 * 📒 ウォークフォワード検証 — 凍結した定義を、未来の新データで答え合わせする
 *
 * なぜ要るか (2026-08-14 時点の到達点):
 *   45検定 → 箱往復 → PEAD → 需給20本と、過去データを掘る検定はことごとく
 *   ゼロに終わった。過去を掘る限り、掘り方を変えるたびに「選択の自由度」が入り込む。
 *   唯一その自由度が無いのが【まだ存在しないデータ】。
 *   よって最終防衛線は、定義を凍結して未来に賭け、未来に判定させること。
 *
 * 装置の約束:
 *   1. 判定に使う条件式は【台帳に保存された文字列】をそのまま使う。
 *      スクリプト側に定義を書かない。書いた瞬間に後知恵で書き換えられるため。
 *   2. 評価対象は登録日より後の entryDate だけ。in-sample は一切混ぜない。
 *   3. 観測が足りなければ判定しない (not_ready)。焦って判定しないことも装置の仕事。
 *   4. 結果は追記のみ。書き換えない (walkforward_results が監査証跡になる)。
 *
 * 統計:
 *   先行きH日の窓は連日で重なるので、素の t は過大になる。
 *   Newey-West (Bartlett窓, lag=H) で自己相関を補正した t を主とする。
 *   参考として、位相をずらした非重複サブサンプルの t (in-sample と同じ計算) も出す。
 */

export interface LedgerRow {
  registeredAt: string;
  id: string;
  label: string;
  pred: string;
  ctlPred: string | null;
  horizon: number;
  expect: "up" | "down";
  inSampleEffect: number | null;
  inSampleT: number | null;
  inSamplePass: boolean | null;
  evaluateAfter: string;
  status: string;
}

export interface WfResult {
  evaluatedAt: string;
  id: string;
  fromDate: string | null;
  toDate: string | null;
  days: number;
  trades: number;
  effect: number | null;
  tNW: number | null;
  tPhased: number | null;
  verdict: "confirmed" | "rejected" | "not_ready";
  note: string;
}

/** 判定に必要な最低観測日数。これ未満なら判定を保留する */
export const MIN_DAYS = 60;
/** 新データでの関門。新データは覗いていないので通常水準 */
export const T_GATE = 2.0;

export const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

export function tSimple(xs: number[]): number {
  if (xs.length < 3) return 0;
  const m = mean(xs);
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
  return sd === 0 ? 0 : m / (sd / Math.sqrt(xs.length));
}

/**
 * Newey-West 補正つき t 値 (Bartlett 窓)。
 * 先行きH日の窓が重なることによる自己相関を補正する。lag は H を既定とする。
 */
export function tNeweyWest(xs: number[], lag: number): number {
  const n = xs.length;
  if (n < 5) return 0;
  const m = mean(xs);
  const dev = xs.map((x) => x - m);
  const gamma = (k: number) => {
    let s = 0;
    for (let i = k; i < n; i++) s += dev[i] * dev[i - k];
    return s / n;
  };
  const L = Math.max(1, Math.min(lag, n - 2));
  let v = gamma(0);
  for (let k = 1; k <= L; k++) v += 2 * (1 - k / (L + 1)) * gamma(k);
  if (!(v > 0)) return 0;
  return m / Math.sqrt(v / n);
}

/** 位相をずらした非重複サブサンプルの t の中央値 (in-sample と同じ計算) */
export function tPhased(xs: number[], H: number): number {
  const ts: number[] = [];
  for (let off = 0; off < H; off++) {
    const sub: number[] = [];
    for (let i = off; i < xs.length; i += H) sub.push(xs[i]);
    if (sub.length >= 5) ts.push(tSimple(sub));
  }
  return ts.length ? median(ts) : 0;
}

const fwdCol = (h: number) => (h === 5 ? "fwd5" : h === 20 ? "fwd20" : "fwd60");

/**
 * 台帳の1行から「日ごとの (シグナル群 − 統制群) の差」を出すクエリを組み立てる。
 *
 * ⚠ pred / ctlPred は台帳に保存された文字列をそのまま埋め込む。
 *   これらは我々自身が登録した内容のみで、外部入力は入らない。
 *   台帳に手で書き足すときは SQL として正しいことを確認すること。
 */
export function buildDiffQuery(
  project: string,
  row: Pick<LedgerRow, "pred" | "ctlPred" | "horizon">,
  fromExclusive: string,
): string {
  const f = fwdCol(row.horizon);
  const ctl = row.ctlPred ?? `NOT (${row.pred})`;
  return `
    WITH base AS (
      SELECT *,
        NTILE(10) OVER (PARTITION BY entryDate ORDER BY loanDaysToCover) AS dtcDecile,
        NTILE(10) OVER (PARTITION BY entryDate ORDER BY terrainScore)    AS terrainDecile
      FROM \`${project}.cavka.margin_panel\`
      WHERE ${f} IS NOT NULL AND entryDate > DATE('${fromExclusive}')
    ),
    cell AS (
      SELECT entryDate, sizeTercile,
        AVG(IF(${row.pred}, ${f}, NULL)) AS sigMean, COUNTIF(${row.pred}) AS sigN,
        AVG(IF(${ctl},      ${f}, NULL)) AS ctlMean, COUNTIF(${ctl})      AS ctlN
      FROM base GROUP BY entryDate, sizeTercile
    )
    SELECT FORMAT_DATE('%Y-%m-%d', entryDate) AS d,
           SAFE_DIVIDE(SUM(sigN * (sigMean - ctlMean)), SUM(sigN)) AS diff,
           SUM(sigN) AS n
    FROM cell
    WHERE sigN > 0 AND ctlN >= 20 AND sigMean IS NOT NULL AND ctlMean IS NOT NULL
    GROUP BY entryDate HAVING diff IS NOT NULL ORDER BY entryDate
  `;
}

/** 日次の差の列から結論を出す。判定条件は宣言どおり固定。 */
export function judge(
  row: LedgerRow,
  rows: { d: string; diff: number; n: number }[],
  todayIso: string,
): WfResult {
  const base = {
    evaluatedAt: todayIso, id: row.id,
    fromDate: rows[0]?.d ?? null, toDate: rows[rows.length - 1]?.d ?? null,
    days: rows.length, trades: rows.reduce((a, r) => a + Number(r.n), 0),
  };
  if (rows.length < MIN_DAYS) {
    return {
      ...base, effect: null, tNW: null, tPhased: null, verdict: "not_ready",
      note: `観測 ${rows.length}日 (判定には ${MIN_DAYS}日必要)。まだ待つ。`,
    };
  }
  const diffs = rows.map((r) => r.diff);
  const effect = mean(diffs);
  const nw = tNeweyWest(diffs, row.horizon);
  const ph = tPhased(diffs, row.horizon);
  const dirOk = row.expect === "up" ? effect > 0 : effect < 0;
  const confirmed = dirOk && Math.abs(nw) >= T_GATE;
  return {
    ...base,
    effect: Math.round(effect * 1000) / 1000,
    tNW: Math.round(nw * 100) / 100,
    tPhased: Math.round(ph * 100) / 100,
    verdict: confirmed ? "confirmed" : "rejected",
    note: confirmed
      ? `新データで再現 (効果 ${effect.toFixed(2)}%, NW-t ${nw.toFixed(2)})`
      : dirOk
        ? `方向は一致するが力不足 (NW-t ${nw.toFixed(2)} < ${T_GATE})`
        : `方向が予測と逆 (効果 ${effect.toFixed(2)}%, 予測は${row.expect === "up" ? "優位" : "劣後"})`,
  };
}

export const WF_RESULT_SCHEMA = [
  { name: "evaluatedAt", type: "DATE" }, { name: "id", type: "STRING" },
  { name: "fromDate", type: "DATE" }, { name: "toDate", type: "DATE" },
  { name: "days", type: "INTEGER" }, { name: "trades", type: "INTEGER" },
  { name: "effect", type: "FLOAT" }, { name: "tNW", type: "FLOAT" },
  { name: "tPhased", type: "FLOAT" }, { name: "verdict", type: "STRING" },
  { name: "note", type: "STRING" },
];
