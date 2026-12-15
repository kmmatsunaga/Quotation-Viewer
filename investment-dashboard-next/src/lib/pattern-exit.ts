/**
 * 🎯 パターン候補の「出口の目安」(利確の線・撤退の線・期限)
 *
 * 2026-12-15 ユーザー要望: 「候補が挙がった時に、離脱タイミングの株価と、
 * 下がりすぎた時の離脱タイミングの株価も出してほしい」
 *
 * 考え方 (数字を決めるのはユーザー。これは型から機械的に引いた出発点):
 *  ・撤退の線 = その型が「崩れた」と言える線。底打ちなら直近の安値、上昇なら中期線。
 *    値動きが荒い銘柄で線が近すぎると、普段のぶれだけで触れてしまうので、
 *    普段の1日の値幅 (ATR) の 1.2 倍は必ず離す。
 *  ・利確の線 = 上にある「節目」(中期線 → 長期線 → 直近の高値) のうち、
 *    撤退までの幅の 1〜3 倍の距離にある最初のもの。
 *    近すぎる節目は割に合わず、遠すぎる節目 (例: 急落後の長期線 +40%) は期限内に届かない。
 *    手頃な節目が無ければ、撤退までの幅の 1.5 倍。
 *  ・期限 = 時間軸ごとの本数。おすすめの検証 (2026-12-08) で一番効いたのは期限だった。
 *
 * 買い候補として読める型にだけ出す (売りの型・横ばいの型には出さない)。
 * 過去にこの線で機械的に出入りしたらどうだったかは scripts/backfill-pattern-daily.mts が測る。
 */
import type { PatternFeatures } from "./chart-patterns";

export type ExitKind = "bottom" | "turn" | "start" | "trend";

export const EXIT_KIND: Record<string, ExitKind> = {
  SD_REV1: "bottom", MD_REV1: "bottom",
  SD_REV2: "turn", MD_REV2: "turn",
  SU_EARLY: "start", MU_EARLY: "start", SW_REV1: "start",
  SU_MID: "trend", MU_MID: "trend",
};

/** 期限の目安 (本数)。中期 (日足) の 10 本はおすすめの出口検証と同じ */
export const EXIT_BARS: Record<string, number> = { short: 5, daily: 10, weekly: 10, monthly: 12 };

export interface ExitGuide {
  kind: ExitKind;
  entry: number;        // 基準にした株価 (判定した足の終値)
  stop: number;         // 撤退の目安
  stopBasis: string;
  target: number;       // 利確の目安
  targetBasis: string;
  stopPct: number;      // 負の数 (%)
  targetPct: number;    // 正の数 (%)
  rr: number;           // 利確までの幅 ÷ 撤退までの幅
  bars: number;         // 期限の目安 (本数)
}

const MIN_RISK_ATR = 1.2; // 撤退の線は普段の1日の値幅のこれ倍は離す
const BUFFER_ATR = 0.3;   // 節目ちょうどではなく少し外に置く
const MIN_RR = 1.0;       // 利確の節目として採る最低の距離 (撤退までの幅の何倍か)
const MAX_RR = 3.0;       // これより遠い節目は期限内に届かないので採らない
const FALLBACK_RR = 1.5;  // 手頃な節目が無いときの利確 = 撤退までの幅のこれ倍

export function exitGuide(patternId: string, f: PatternFeatures, axis: string = "daily"): ExitGuide | null {
  const kind = EXIT_KIND[patternId];
  if (!kind) return null;
  const n = f.norm;
  const entry = f.close;
  const atr = n.atr;
  if (!(entry > 0) || !(atr > 0)) return null;
  const maM = f.maValues.ma25, maL = f.maValues.ma75;
  const buf = BUFFER_ATR * atr;

  // ── 撤退の線 ──
  let stop: number, stopBasis: string;
  if (kind === "bottom") {
    stop = n.lowM - buf;
    stopBasis = "直近の安値の少し下 (ここを割ると底打ちの見立てが外れ)";
  } else {
    stop = maM - buf;
    stopBasis = "中期線の少し下 (ここを割ると上向きの型が崩れる)";
    // 中期線より直近の安値のほうが近ければそちら (底そのものが最後の砦)
    if (kind === "turn" && n.lowM - buf > stop) { stop = n.lowM - buf; stopBasis = "直近の安値の少し下"; }
  }
  if (entry - stop < MIN_RISK_ATR * atr) {
    stop = entry - MIN_RISK_ATR * atr;
    stopBasis = "普段の1日の値幅の1.2倍下 (型の線が近すぎるため、ぶれで触れない位置)";
  }
  const risk = entry - stop;
  if (!(risk > 0) || !(stop > 0)) return null;

  // ── 利確の線: 上にある節目のうち、割に合う最初のもの ──
  const cands: { v: number; label: string }[] = [];
  if (kind === "bottom") cands.push({ v: maM, label: "中期線" });
  if (kind === "bottom" || kind === "turn") cands.push({ v: maL, label: "長期線" });
  if (kind !== "trend") {
    cands.push({ v: n.highL, label: "直近の高値" });
    cands.push({ v: n.high2L, label: "その前の高値" });
  }
  cands.sort((a, b) => a.v - b.v);
  const hit = cands.find((c) => c.v - entry >= MIN_RR * risk && c.v - entry <= MAX_RR * risk);
  const target = hit ? hit.v : entry + FALLBACK_RR * risk;
  const targetBasis = hit ? `${hit.label}まで` : "撤退までの幅の1.5倍 (上の節目が近すぎるか遠すぎるため)";

  const r = (v: number) => (v >= 1000 ? Math.round(v) : Math.round(v * 10) / 10);
  return {
    kind, entry,
    stop: r(stop), stopBasis,
    target: r(target), targetBasis,
    stopPct: Math.round((stop / entry - 1) * 1000) / 10,
    targetPct: Math.round((target / entry - 1) * 1000) / 10,
    rr: Math.round(((target - entry) / risk) * 10) / 10,
    bars: EXIT_BARS[axis] ?? 10,
  };
}
