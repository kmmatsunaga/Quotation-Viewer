/**
 * 📦 箱往復スクリーナー — 「同じ動きを繰り返し、いまもその中にいる」銘柄を測る
 *
 * ユーザーの要望 (2026-08-13):
 *   「きわめて同じようなチャートの変動を繰り返している、そしていまもそのループの中に
 *     ある銘柄を検索したい。NTTが135〜150を行ったり来たり、みたいなやつ」
 *
 * 設計の要点:
 *  1. 箱は【終値の分位点】で作る。BQ に日中高安が無いこと以上に、ヒゲを箱の端と
 *     見なさないほうが「往復」の定義が安定するため、これは妥協ではなく選択。
 *  2. 往復はヒステリシス付き状態機械で数える。単純な「上端タッチ回数」だと
 *     端の周りの上下動を何十回も往復と誤カウントする。
 *  3. 「きわめて同じような」= 振幅と所要日数の【ばらつきの小ささ】。
 *     往復回数だけでは、大きい波と小さい波が混ざったものを弾けない。
 *  4. ドリフト条件が最重要。これが無いと上昇トレンドの途中を全部「箱」と誤認する。
 *     実測: 三菱UFJ (2年で+98%) は往復0.5回・ドリフト+1.35箱で正しく落ちた。
 *  5. 「いまもループの中」を必ず判定する。実測で NTT ですら現在112% =
 *     箱を上抜けており、通説の銘柄が今はループ外という事実があった。
 *
 * ⚠ この指標は【過去に箱をあてはめて測っている】ため、後知恵バイアスを構造的に持つ。
 *    「箱だった銘柄が、その後も箱であり続けるか」は別途 out-of-sample 検証が必要
 *    (scripts/verify-range-loops.mts)。近縁の「ヨコヨコ論」は日足では既に棄却済み
 *    (t=-0.6, CHANGELOG 参照)。採用の可否は検証の結果で決める。
 */

export interface RangeLoopMetrics {
  /** 箱の下端 (終値の10パーセンタイル) */
  low: number;
  /** 箱の上端 (終値の90パーセンタイル) */
  high: number;
  /** 箱の幅 % = (high/low - 1) * 100 */
  widthPct: number;
  /** 箱 (±10%余裕) に収まっていた日の割合 % */
  containedPct: number;
  /** 往復回数 (下端→上端 を1往復として、片道は0.5) */
  roundTrips: number;
  /** 各片道の振幅 % のばらつき (変動係数)。小さいほど「同じ動きの繰り返し」 */
  amplitudeCv: number | null;
  /** 各片道の所要日数のばらつき (変動係数)。小さいほどリズムが一定 */
  durationCv: number | null;
  /** 片道の平均振幅 % — 往復で狙える値幅の目安 */
  meanLegPct: number | null;
  /** 片道の平均所要日数 */
  meanLegDays: number | null;
  /** トレンド性: (直近20日平均 − 期間最初20日平均) ÷ 箱の高さ。0付近なら無トレンド */
  driftBoxes: number;
  /** 現在位置 % (0=下端, 100=上端)。マイナスや100超は箱の外 */
  nowPos: number;
  /** 最後に箱の端 (下端20%以下 or 上端80%以上) に触れてからの営業日数 */
  daysSinceLastTouch: number | null;
  /** 直近の端がどちらだったか */
  lastTouch: "low" | "high" | null;
  /** いまもループの中にいるか */
  inLoop: boolean;
  /** 総合スコア 0-100 (ランキング用) */
  loopScore: number;
  /** 判定に使った営業日数 */
  bars: number;
}

/** 箱の端とみなす位置 (ヒステリシス) */
export const LOW_ZONE = 0.2;
export const HIGH_ZONE = 0.8;
/** 箱からのはみ出し許容 (箱の高さに対する比) */
export const CONTAIN_TOL = 0.10;
/** 「いま箱の中」と認める位置の範囲 */
export const IN_LOOP_MIN = -0.15;
export const IN_LOOP_MAX = 1.15;

/** 採用条件 (スクリーナーの関門) */
export const LOOP_GATES = {
  /** 最低営業日数。2年窓で欠損の多い銘柄を落とす */
  MIN_BARS: 400,
  /** 箱が狭すぎると往復してもコストに負ける / 広すぎるとただの乱高下 */
  MIN_WIDTH_PCT: 8,
  MAX_WIDTH_PCT: 60,
  /** 箱に収まっていた割合 */
  MIN_CONTAINED_PCT: 85,
  /** 最低往復回数。2年で2往復未満は「繰り返し」と呼べない */
  MIN_ROUND_TRIPS: 2,
  /** 振幅のばらつき上限。NTT実測=0.10、KDDI(トレンド混じり)=0.31 */
  MAX_AMPLITUDE_CV: 0.45,
  /** トレンド性の上限。実測: NTT +0.06 / トヨタ +0.37 / 三菱UFJ +1.35 */
  MAX_ABS_DRIFT: 0.6,
} as const;

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

function cv(xs: number[]): number | null {
  if (xs.length < 2) return null;
  const m = mean(xs);
  if (m === 0) return null;
  const sd = Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
  return sd / Math.abs(m);
}

function quantile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)));
  return sorted[i];
}

/**
 * 終値の系列 (日付昇順) から箱往復の指標を計算する。
 * closes.length < MIN_BARS でも計算はする (関門判定は呼び出し側の責務)。
 */
export function computeRangeLoop(closes: number[]): RangeLoopMetrics | null {
  const c = closes.filter((v) => typeof v === "number" && isFinite(v) && v > 0);
  if (c.length < 60) return null;

  const sorted = [...c].sort((a, b) => a - b);
  const low = quantile(sorted, 0.10);
  const high = quantile(sorted, 0.90);
  if (!(high > low)) return null;

  const height = high - low;
  const pos = (v: number) => (v - low) / height;
  const widthPct = (high / low - 1) * 100;

  const tol = height * CONTAIN_TOL;
  const containedPct = (c.filter((v) => v >= low - tol && v <= high + tol).length / c.length) * 100;

  // ── 往復: ヒステリシス付き状態機械 ──
  // 下端ゾーンに入ったら LOW、上端ゾーンに入ったら HIGH。
  // 同じ状態の連続は1回として数えるので、端の周りの往復ノイズを拾わない。
  let state: "LOW" | "HIGH" | null = null;
  const turns: { price: number; idx: number; side: "LOW" | "HIGH" }[] = [];
  for (let i = 0; i < c.length; i++) {
    const p = pos(c[i]);
    if (p <= LOW_ZONE && state !== "LOW") { state = "LOW"; turns.push({ price: c[i], idx: i, side: "LOW" }); }
    else if (p >= HIGH_ZONE && state !== "HIGH") { state = "HIGH"; turns.push({ price: c[i], idx: i, side: "HIGH" }); }
  }

  const legPcts: number[] = [];
  const legDays: number[] = [];
  for (let i = 1; i < turns.length; i++) {
    legPcts.push(Math.abs(turns[i].price / turns[i - 1].price - 1) * 100);
    legDays.push(turns[i].idx - turns[i - 1].idx);
  }
  const roundTrips = legPcts.length / 2;

  // ── トレンド性 ──
  const head = mean(c.slice(0, 20));
  const tail = mean(c.slice(-20));
  const driftBoxes = (tail - head) / height;

  // ── 現在地 ──
  const now = c[c.length - 1];
  const nowPosRatio = pos(now);
  const last = turns.length ? turns[turns.length - 1] : null;
  const daysSinceLastTouch = last ? c.length - 1 - last.idx : null;

  // 「いまもループの中」= 箱の内側にいて、かつ端に触れた記憶が古すぎない。
  // 端から1年以上離れているなら、それはもう別の相場と考える。
  const inLoop =
    nowPosRatio >= IN_LOOP_MIN &&
    nowPosRatio <= IN_LOOP_MAX &&
    daysSinceLastTouch != null &&
    daysSinceLastTouch <= 250;

  const amplitudeCv = cv(legPcts);
  const durationCv = cv(legDays);

  // ── スコア: 関門を通った中での順位付け用 ──
  // 「繰り返しの多さ」「揃い方」「無トレンド性」「いま下端に近いか」の合成。
  // 重みは恣意的 (統計的裏付けは無い) ので、あくまで並べ替えの道具として扱う。
  const sRepeat = Math.min(1, roundTrips / 6);                       // 6往復で満点
  const sTidy = amplitudeCv == null ? 0 : Math.max(0, 1 - amplitudeCv / 0.5);
  const sFlat = Math.max(0, 1 - Math.abs(driftBoxes) / 0.6);
  const sContain = Math.max(0, (containedPct - 80) / 20);
  const sNearLow = Math.max(0, 1 - Math.max(0, nowPosRatio) / 0.5);  // 下端で1、中央で0
  const loopScore = Math.round(
    (sRepeat * 30 + sTidy * 25 + sFlat * 20 + sContain * 15 + sNearLow * 10) * 10,
  ) / 10;

  return {
    low, high,
    widthPct: Math.round(widthPct * 10) / 10,
    containedPct: Math.round(containedPct * 10) / 10,
    roundTrips,
    amplitudeCv: amplitudeCv == null ? null : Math.round(amplitudeCv * 100) / 100,
    durationCv: durationCv == null ? null : Math.round(durationCv * 100) / 100,
    meanLegPct: legPcts.length ? Math.round(mean(legPcts) * 10) / 10 : null,
    meanLegDays: legDays.length ? Math.round(mean(legDays)) : null,
    driftBoxes: Math.round(driftBoxes * 100) / 100,
    nowPos: Math.round(nowPosRatio * 1000) / 10,
    daysSinceLastTouch,
    lastTouch: last ? (last.side === "LOW" ? "low" : "high") : null,
    inLoop,
    loopScore,
    bars: c.length,
  };
}

/** 関門通過判定。inLoop は含めない (箱を抜けた銘柄も別用途で拾えるように) */
export function passesLoopGates(m: RangeLoopMetrics): boolean {
  return (
    m.bars >= LOOP_GATES.MIN_BARS &&
    m.widthPct >= LOOP_GATES.MIN_WIDTH_PCT &&
    m.widthPct <= LOOP_GATES.MAX_WIDTH_PCT &&
    m.containedPct >= LOOP_GATES.MIN_CONTAINED_PCT &&
    m.roundTrips >= LOOP_GATES.MIN_ROUND_TRIPS &&
    m.amplitudeCv != null && m.amplitudeCv <= LOOP_GATES.MAX_AMPLITUDE_CV &&
    Math.abs(m.driftBoxes) <= LOOP_GATES.MAX_ABS_DRIFT
  );
}
