/**
 * Chart Pattern Recognition Engine
 * iSpeed-style 25-pattern classification using MA5/MA25/MA75
 *
 * Grid: 5 directions × 5 phases
 *   Direction: 上昇 / やや上昇 / 横ばい / やや下降 / 下降
 *   Phase:     初期 / 中期 / 後期 / 転換初期 / 転換中期
 */

// ─── Types ───────────────────────────────────────────────────────

export type PatternDirection =
  | "strong_up"    // 上昇
  | "mild_up"      // やや上昇
  | "sideways"     // 横ばい
  | "mild_down"    // やや下降
  | "strong_down"; // 下降

export type PatternPhase =
  | "early"          // 初期
  | "mid"            // 中期
  | "late"           // 後期
  | "reversal_early" // 転換初期
  | "reversal_mid";  // 転換中期

export interface PatternInfo {
  id: string;
  direction: PatternDirection;
  phase: PatternPhase;
  label: string;        // Japanese name
  labelEn: string;      // English name
  description: string;  // Short description
  signal: "buy" | "sell" | "neutral" | "watch";
  strength: 1 | 2 | 3 | 4 | 5; // 1=weak, 5=strong
}

export interface MAValues {
  ma5: number;
  ma25: number;
  ma75: number;
}

export interface MASlopes {
  ma5Slope: number;   // normalized slope (% change per bar)
  ma25Slope: number;
  ma75Slope: number;
}

export interface PatternFeatures {
  maValues: MAValues;
  maSlopes: MASlopes;
  maOrder: "bull" | "bear" | "mixed"; // MA5 > MA25 > MA75 = bull
  priceVsMa5: number;   // price deviation from MA5 (%)
  priceVsMa25: number;  // price deviation from MA25 (%)
  priceVsMa75: number;  // price deviation from MA75 (%)
  roc5: number;         // 5-day rate of change (%)
  roc20: number;        // 20-day rate of change (%)
  ma5CrossMa25: "golden" | "dead" | "none"; // recent cross
  ma25CrossMa75: "golden" | "dead" | "none";
  maSpread: number;     // spread between MA5 and MA75 (%)
  maSpreading: boolean; // MAs are diverging
  maConverging: boolean; // MAs are converging
  higherHighs: boolean;
  lowerLows: boolean;
  volatility: number;   // recent volatility
  close: number;
  /** 銘柄の値動きの大きさと窓の長さで割った特徴量。判定はこちらだけで行う */
  norm: NormFeatures;
}

/**
 * 正規化した特徴量。z = 1.0 は「値動きがランダムでも、その銘柄・その窓なら普通に出る大きさ」。
 * これで MA5 と MA75、日足と月足、電力株と半導体株を同じ物差しで比べられる。
 */
export interface NormFeatures {
  windows: MAWindows;
  sigmaPct: number;        // 1本あたりの普段の値動き (%)
  sigmaRaw: number;        // 同じもの (丸めなし・比率)
  atr: number;             // ATR(14) 円
  zS: number; zM: number; zL: number;             // 短期線・中期線・長期線の傾き
  zSPrev: number; zMPrev: number; zLPrev: number; // 5本前の傾き
  zMMax: number; zMMin: number;                   // 直近 m/2 本での中期線の傾きの最大・最小
  relSM: 1 | -1; ageSM: number; prevAgeSM: number; // 短期線と中期線の上下・続いた本数・その前の逆の並びの本数
  relML: 1 | -1; ageML: number;                    // 中期線と長期線の上下・続いた本数
  dS: number; dM: number; dL: number;             // 株価と各線の距離
  spreadZ: number; spreadZ5: number; spreadZM: number; // 3本の線の開き (今 / 5本前 / m本前)
  gapSM: number; gapSM5: number;                  // 短期線と中期線の間隔 (今 / 5本前)
  highM: number; lowM: number; barsSinceHighM: number; barsSinceLowM: number; // 直近m本の高値・安値
  highL: number; lowL: number;                    // 直近l本の高値・安値
  high2L: number; low2L: number;                  // 直近2l本の高値・安値
  rangeHigh: number; rangeLow: number;            // 3本前までの m本の終値の上限・下限
  flatAge: number; flatAge5: number;              // 中期線が横ばいの帯にいる本数 (今から / 5本前から)
  flatAgeL: number; flatAgeL5: number;            // 長期線が横ばいの帯にいる本数 (今から / 5本前から)
  volRatio: number;                               // 直近10本の値動き ÷ 直近60本
  tiltL: number; tilt2L: number; tiltL5: number;  // 両端の高さの差 ÷ 値幅 (l本 / 2l本 / 5本前までのl本)。横ばいなら 0 に近い
}

/** 見本としての条件を1つずつ確かめた結果 (画面で「なぜこの型か」を見せるため) */
export interface PatternCheck { label: string; ok: "yes" | "partly" | "no"; must: boolean }

export interface DetectedPattern {
  pattern: PatternInfo;
  /** 見本としての質 0-100 (旧「信頼度」と同じ欄。どの型も満点は 100) */
  confidence: number;
  /** A = 見本になる / B = 形は合っている / C = このマスに近いが型崩れ */
  grade: "A" | "B" | "C";
  checks: PatternCheck[];
  features: PatternFeatures;
  timeframe: string;    // "short" | "daily" | "weekly" | "monthly"
}

export interface Candle {
  time: string | number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

// ─── Pattern Definitions (25 patterns) ───────────────────────────

export const PATTERNS: PatternInfo[] = [
  // === 上昇 (Strong Up) ===
  {
    id: "SU_EARLY", direction: "strong_up", phase: "early",
    label: "上昇初期", labelEn: "Early Uptrend",
    description: "短期線が中期線をゴールデンクロス。長期線は横ばい〜上向き。上昇トレンドの始まり",
    signal: "buy", strength: 5,
  },
  {
    id: "SU_MID", direction: "strong_up", phase: "mid",
    label: "上昇中期", labelEn: "Mid Uptrend",
    description: "短期線>中期線>長期線で全て上向き。パーフェクトオーダー。強い上昇継続",
    signal: "buy", strength: 4,
  },
  {
    id: "SU_LATE", direction: "strong_up", phase: "late",
    label: "上昇後期", labelEn: "Late Uptrend",
    description: "短期線>中期線>長期線だが短期線の傾きが緩やかに。線の間隔が縮小傾向",
    signal: "watch", strength: 3,
  },
  {
    id: "SU_REV1", direction: "strong_up", phase: "reversal_early",
    label: "上昇→転換初期", labelEn: "Uptrend Reversal Start",
    description: "短期線が横ばい〜下向きに。中期線・長期線はまだ上向き。天井形成の兆し",
    signal: "watch", strength: 3,
  },
  {
    id: "SU_REV2", direction: "strong_up", phase: "reversal_mid",
    label: "上昇→転換中期", labelEn: "Uptrend Reversal",
    description: "短期線が中期線をデッドクロス。長期線はまだ上向き。トレンド転換の確認",
    signal: "sell", strength: 4,
  },

  // === やや上昇 (Mild Up) ===
  {
    id: "MU_EARLY", direction: "mild_up", phase: "early",
    label: "やや上昇初期", labelEn: "Early Mild Uptrend",
    description: "短期線が上向きで中期線を上抜け。長期線は横ばい。緩やかな回復の始まり",
    signal: "buy", strength: 3,
  },
  {
    id: "MU_MID", direction: "mild_up", phase: "mid",
    label: "やや上昇中期", labelEn: "Mid Mild Uptrend",
    description: "短期線>中期線で緩やかに上昇。長期線が追いつき始める。安定した上昇",
    signal: "buy", strength: 3,
  },
  {
    id: "MU_LATE", direction: "mild_up", phase: "late",
    label: "やや上昇後期", labelEn: "Late Mild Uptrend",
    description: "3本の線が接近し上向き。方向感が薄れてきている",
    signal: "neutral", strength: 2,
  },
  {
    id: "MU_REV1", direction: "mild_up", phase: "reversal_early",
    label: "やや上昇→転換初期", labelEn: "Mild Up Reversal Start",
    description: "短期線がフラット化。線の間のスプレッドが縮小。勢い失速",
    signal: "watch", strength: 2,
  },
  {
    id: "MU_REV2", direction: "mild_up", phase: "reversal_mid",
    label: "やや上昇→転換中期", labelEn: "Mild Up Reversal",
    description: "短期線が中期線を下回り始める。上昇トレンドの終了示唆",
    signal: "sell", strength: 3,
  },

  // === 横ばい (Sideways) ===
  {
    id: "SW_EARLY", direction: "sideways", phase: "early",
    label: "横ばい初期", labelEn: "Early Sideways",
    description: "3本の線が収束し始めている。方向感のない展開の入口",
    signal: "neutral", strength: 1,
  },
  {
    id: "SW_MID", direction: "sideways", phase: "mid",
    label: "横ばい中期", labelEn: "Mid Sideways",
    description: "3本の線がほぼ同水準で横ばい。レンジ相場の継続",
    signal: "neutral", strength: 1,
  },
  {
    id: "SW_LATE", direction: "sideways", phase: "late",
    label: "横ばい後期", labelEn: "Late Sideways",
    description: "長期横ばいから線が動き始める兆候。ブレイクアウトの準備段階",
    signal: "watch", strength: 2,
  },
  {
    id: "SW_REV1", direction: "sideways", phase: "reversal_early",
    label: "横ばい→上放れ初期", labelEn: "Breakout Start (Up)",
    description: "短期線が上に動き始め、中期線・長期線から乖離。上方ブレイクの兆候",
    signal: "buy", strength: 4,
  },
  {
    id: "SW_REV2", direction: "sideways", phase: "reversal_mid",
    label: "横ばい→下放れ初期", labelEn: "Breakdown Start (Down)",
    description: "短期線が下に動き始め、中期線・長期線から乖離。下方ブレイクの兆候",
    signal: "sell", strength: 4,
  },

  // === やや下降 (Mild Down) ===
  {
    id: "MD_EARLY", direction: "mild_down", phase: "early",
    label: "やや下降初期", labelEn: "Early Mild Downtrend",
    description: "短期線が中期線を下抜け。長期線は横ばい。緩やかな下落の始まり",
    signal: "sell", strength: 3,
  },
  {
    id: "MD_MID", direction: "mild_down", phase: "mid",
    label: "やや下降中期", labelEn: "Mid Mild Downtrend",
    description: "短期線<中期線で緩やかに下降。長期線も下向きに転換中",
    signal: "sell", strength: 3,
  },
  {
    id: "MD_LATE", direction: "mild_down", phase: "late",
    label: "やや下降後期", labelEn: "Late Mild Downtrend",
    description: "3本の線が接近し下向き。下落の勢いが弱まっている",
    signal: "watch", strength: 2,
  },
  {
    id: "MD_REV1", direction: "mild_down", phase: "reversal_early",
    label: "やや下降→転換初期", labelEn: "Mild Down Reversal Start",
    description: "短期線がフラット化〜上向きに。底打ちの兆し",
    signal: "watch", strength: 3,
  },
  {
    id: "MD_REV2", direction: "mild_down", phase: "reversal_mid",
    label: "やや下降→転換中期", labelEn: "Mild Down Reversal",
    description: "短期線が中期線を上抜け。下降トレンドからの反転示唆",
    signal: "buy", strength: 4,
  },

  // === 下降 (Strong Down) ===
  {
    id: "SD_EARLY", direction: "strong_down", phase: "early",
    label: "下降初期", labelEn: "Early Downtrend",
    description: "短期線が中期線をデッドクロス。長期線は横ばい〜下向き。下降トレンドの始まり",
    signal: "sell", strength: 5,
  },
  {
    id: "SD_MID", direction: "strong_down", phase: "mid",
    label: "下降中期", labelEn: "Mid Downtrend",
    description: "短期線<中期線<長期線で全て下向き。逆パーフェクトオーダー。強い下落継続",
    signal: "sell", strength: 4,
  },
  {
    id: "SD_LATE", direction: "strong_down", phase: "late",
    label: "下降後期", labelEn: "Late Downtrend",
    description: "短期線<中期線<長期線だが短期線の傾きが緩やかに。セリングクライマックスの可能性",
    signal: "watch", strength: 3,
  },
  {
    id: "SD_REV1", direction: "strong_down", phase: "reversal_early",
    label: "下降→転換初期", labelEn: "Downtrend Reversal Start",
    description: "短期線が横ばい〜上向きに。中期線・長期線はまだ下向き。底打ちの兆し",
    signal: "watch", strength: 3,
  },
  {
    id: "SD_REV2", direction: "strong_down", phase: "reversal_mid",
    label: "下降→転換中期", labelEn: "Downtrend Reversal",
    description: "短期線が中期線をゴールデンクロス。長期線はまだ下向き。トレンド転換の確認",
    signal: "buy", strength: 5,
  },
];

// ─── 下ごしらえ (1系列につき1回) ─────────────────────────────────

/**
 * MA窓の組。時間軸4分割 (2026-09-11) 用:
 *   短期 {5,10,20} 日足 / 中期 {5,25,75} 日足 /
 *   長期 {13,26,52} 週足 / 超長期 {12,36,60} 月足
 * 判定は「その銘柄の普段の値動き」と「窓の長さ」で割った数字 (z) で行うので、
 * 25パターンの意味は全時間軸・全銘柄で同じに保たれる。
 */
export interface MAWindows { s: number; m: number; l: number }
export const DEFAULT_WINDOWS: MAWindows = { s: 5, m: 25, l: 75 };

/** 系列ごとに1回だけ計算しておくもの。過去の全日を判定するバッチが O(n) で回るようにする */
export interface PreparedSeries {
  closes: number[];
  highs: number[];
  lows: number[];
  maS: (number | null)[];
  maM: (number | null)[];
  maL: (number | null)[];
  absRetCum: number[]; // |前の足からの変化率| の累積
  trCum: number[];     // True Range の累積
  windows: MAWindows;
}

function sma(closes: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null);
  let sum = 0;
  for (let i = 0; i < closes.length; i++) {
    sum += closes[i];
    if (i >= period) sum -= closes[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function prepareSeries(candles: Candle[], windows: MAWindows = DEFAULT_WINDOWS): PreparedSeries {
  const closes = candles.map((c) => c.close);
  const highs = candles.map((c) => c.high);
  const lows = candles.map((c) => c.low);
  const absRetCum = new Array<number>(closes.length).fill(0);
  const trCum = new Array<number>(closes.length).fill(0);
  for (let j = 0; j < closes.length; j++) {
    if (j === 0) { trCum[0] = highs[0] - lows[0]; continue; }
    const prev = closes[j - 1];
    absRetCum[j] = absRetCum[j - 1] + (prev > 0 ? Math.abs(closes[j] / prev - 1) : 0);
    const tr = Math.max(highs[j] - lows[j], Math.abs(highs[j] - prev), Math.abs(lows[j] - prev));
    trCum[j] = trCum[j - 1] + tr;
  }
  return {
    closes, highs, lows,
    maS: sma(closes, windows.s), maM: sma(closes, windows.m), maL: sma(closes, windows.l),
    absRetCum, trCum, windows,
  };
}

// ─── 特徴量 ──────────────────────────────────────────────────────

const K = 5; // 傾きを測る本数

/**
 * 「偶然でも出る傾き」の大きさ。値動きがランダムなとき、n本移動平均の K本変化の標準偏差は
 * σ × この係数 になる (各足のリターンにかかる重みが台形になることから導出)。
 * これで割ると、MA5 と MA75、日足と月足、電力株と半導体株の傾きを同じ物差しで比べられる。
 */
function slopeSd(n: number): number {
  const k = Math.min(K, n);
  return Math.sqrt(((k - 1) * k * (2 * k - 1)) / 3 + (n - k + 1) * k * k) / n;
}
/** 株価と n本移動平均の距離の、ランダムなときの標準偏差 (σ単位) */
function distSd(n: number): number {
  return Math.sqrt(((n - 1) * (2 * n - 1)) / (6 * n));
}

function detectCross(
  fast: (number | null)[],
  slow: (number | null)[],
  idx: number,
  window: number = 5
): "golden" | "dead" | "none" {
  for (let i = Math.max(1, idx - window + 1); i <= idx; i++) {
    const pf = fast[i - 1], ps = slow[i - 1], cf = fast[i], cs = slow[i];
    if (pf != null && ps != null && cf != null && cs != null) {
      if (pf <= ps && cf > cs) return "golden";
      if (pf >= ps && cf < cs) return "dead";
    }
  }
  return "none";
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function featuresAt(P: PreparedSeries, i: number): PatternFeatures | null {
  const { closes, highs, lows, maS, maM, maL } = P;
  const { s, m, l } = P.windows;
  if (i < l + K - 1 || i >= closes.length) return null; // 最長MA + 傾き測定の余白

  const ma5 = maS[i], ma25 = maM[i], ma75 = maL[i];
  const pS = maS[i - K], pM = maM[i - K], pL = maL[i - K];
  if (ma5 == null || ma25 == null || ma75 == null || pS == null || pM == null || pL == null) return null;
  const close = closes[i];
  if (!(close > 0) || !(pS > 0) || !(pM > 0) || !(pL > 0)) return null;

  // ── 普段の値動きの大きさ σ (1本あたり)。決算の窓1本で膨らまないよう平均絶対変化から出す ──
  //    直近だけで測ると、静かな底ばいでの小さな動きを「大きな動き」と見てしまうので、
  //    チャートに映る長さ (長期線の約3倍) で測った値の8割を下限にする
  const nSig = Math.min(60, i);
  const nLong = Math.min(Math.max(60, l * 3), i);
  const sigma = Math.max(
    0.002,
    ((P.absRetCum[i] - P.absRetCum[i - nSig]) / nSig) * 1.2533,
    ((P.absRetCum[i] - P.absRetCum[i - nLong]) / nLong) * 1.2533 * 0.8
  );
  const sdS = sigma * slopeSd(s), sdM = sigma * slopeSd(m), sdL = sigma * slopeSd(l);

  const zOf = (arr: (number | null)[], j: number, sd: number): number | null => {
    const a = arr[j], b = j - K >= 0 ? arr[j - K] : null;
    if (a == null || b == null || b <= 0) return null;
    return (a / b - 1) / sd;
  };
  const zS = (ma5 / pS - 1) / sdS;
  const zM = (ma25 / pM - 1) / sdM;
  const zL = (ma75 / pL - 1) / sdL;
  const zSPrev = zOf(maS, i - K, sdS) ?? zS;
  const zMPrev = zOf(maM, i - K, sdM) ?? zM;
  const zLPrev = zOf(maL, i - K, sdL) ?? zL;

  // 直近 m/2 本での中期線の傾きの最大・最小 (「少し前まで強く傾いていた」を覚えておく)
  let zMMax = zM, zMMin = zM;
  for (let j = i - 1, c = 0; c < Math.round(m / 2); j--, c++) {
    const z = zOf(maM, j, sdM);
    if (z == null) break;
    if (z > zMMax) zMMax = z;
    if (z < zMMin) zMMin = z;
  }

  // 中期線が横ばいの帯に入ってからの本数 (今から / 5本前から)
  const flatRun = (from: number): number => {
    let c = 0;
    for (let j = from; j >= 0 && c < m * 3; j--) {
      const z = zOf(maM, j, sdM);
      if (z == null || Math.abs(z) >= 0.6) break;
      c++;
    }
    return c;
  };
  const flatAge = flatRun(i);
  const flatAge5 = flatRun(i - K);
  // 長期線が横ばいの帯にいる本数 (これが長い = 株価が長いこと同じ水準を行き来している)
  const flatRunL = (from: number): number => {
    let c = 0;
    for (let j = from; j >= 0 && c < m * 3; j--) {
      const z = zOf(maL, j, sdL);
      if (z == null || Math.abs(z) >= 0.6) break;
      c++;
    }
    return c;
  };
  const flatAgeL = flatRunL(i);
  const flatAgeL5 = flatRunL(i - K);

  // ── 線の上下関係がいつから続いているか ──
  const relAt = (a: (number | null)[], b: (number | null)[], j: number): number => {
    const x = a[j], y = b[j];
    if (x == null || y == null) return NaN;
    return x >= y ? 1 : -1;
  };
  const relSM = relAt(maS, maM, i) as 1 | -1;
  let ageSM = 1, j = i - 1;
  const capSM = m * 4;
  while (j >= 0 && ageSM < capSM && relAt(maS, maM, j) === relSM) { ageSM++; j--; }
  let prevAgeSM = 0;
  while (j >= 0 && prevAgeSM < capSM && relAt(maS, maM, j) === -relSM) { prevAgeSM++; j--; }
  const relML = relAt(maM, maL, i) as 1 | -1;
  let ageML = 1;
  j = i - 1;
  while (j >= 0 && ageML < l * 4 && relAt(maM, maL, j) === relML) { ageML++; j--; }

  // ── 株価と線の距離 (σ単位) ──
  const dS = (close / ma5 - 1) / (sigma * distSd(s));
  const dM = (close / ma25 - 1) / (sigma * distSd(m));
  const dL = (close / ma75 - 1) / (sigma * distSd(l));

  // ── 3本の線の開き ──
  const spreadAt = (jj: number): number | null => {
    const a = maS[jj], b = maM[jj], c = maL[jj];
    if (a == null || b == null || c == null) return null;
    const hi = Math.max(a, b, c), lo = Math.min(a, b, c);
    return (hi / lo - 1) / (sigma * Math.sqrt(l));
  };
  const spreadZ = spreadAt(i) ?? 0;
  const spreadZ5 = spreadAt(i - K) ?? spreadZ;
  const spreadZM = spreadAt(i - m) ?? spreadZ;
  const gapSM = (ma5 / ma25 - 1) / (sigma * Math.sqrt(m));
  const gapSM5 = (pS / pM - 1) / (sigma * Math.sqrt(m));

  // ── 直近の高値・安値 (m本 / l本) と、そこからの本数 ──
  let hiM = -Infinity, loM = Infinity, hiMi = i, loMi = i;
  let hiL = -Infinity, loL = Infinity;
  let hi2L = -Infinity, lo2L = Infinity; // 直近 2l 本
  let hiL5 = -Infinity, loL5 = Infinity; // 5本前までの l 本
  for (let q = i; q > i - l * 2 && q >= 0; q--) {
    if (q > i - m) {
      if (highs[q] > hiM) { hiM = highs[q]; hiMi = q; }
      if (lows[q] < loM) { loM = lows[q]; loMi = q; }
    }
    if (q > i - l) {
      if (highs[q] > hiL) hiL = highs[q];
      if (lows[q] < loL) loL = lows[q];
    }
    if (q <= i - K && q > i - K - l) {
      if (highs[q] > hiL5) hiL5 = highs[q];
      if (lows[q] < loL5) loL5 = lows[q];
    }
    if (highs[q] > hi2L) hi2L = highs[q];
    if (lows[q] < lo2L) lo2L = lows[q];
  }
  // 傾き (tilt): 期間の両端の高さの差 ÷ その期間の値幅。
  // z は「日々のぶれに対して意味のある傾きか」を見るが、ゆっくり着実に上がり続ける銘柄は
  // z では横ばいに見えてしまう。チャートを目で見たときの「右肩上がり」をこれで拾う。
  const tiltOf = (end: number, span: number, hi: number, lo: number): number => {
    const a = maS[end], b = end - span >= 0 ? maS[end - span] : null;
    if (a == null || b == null || !(hi > lo)) return 0;
    return (a - b) / (hi - lo);
  };
  const tiltL = tiltOf(i, l, hiL, loL);
  const tilt2L = i - l * 2 >= 0 && maS[i - l * 2] != null ? tiltOf(i, l * 2, hi2L, lo2L) : tiltL;
  const tiltL5 = tiltOf(i - K, l, hiL5, loL5);

  // ── 横ばいの上限・下限 (3本前までの m本の終値) ──
  let rangeHigh = -Infinity, rangeLow = Infinity;
  for (let q = i - 3; q > i - 3 - m && q >= 0; q--) {
    if (closes[q] > rangeHigh) rangeHigh = closes[q];
    if (closes[q] < rangeLow) rangeLow = closes[q];
  }

  // ── 値動きの縮み (直近10本 ÷ 直近60本) ──
  const n10 = Math.min(10, i), n60 = Math.min(60, i);
  const v10 = (P.absRetCum[i] - P.absRetCum[i - n10]) / n10;
  const v60 = (P.absRetCum[i] - P.absRetCum[i - n60]) / n60;
  const volRatio = v60 > 0 ? v10 / v60 : 1;

  // ── ATR(14) ──
  const nAtr = Math.min(14, i);
  const atr = (P.trCum[i] - P.trCum[i - nAtr]) / nAtr;

  // ── 旧来の項目 (他の画面・遷移予測が読むので残す) ──
  let maOrder: "bull" | "bear" | "mixed" = "mixed";
  if (ma5 > ma25 && ma25 > ma75) maOrder = "bull";
  else if (ma5 < ma25 && ma25 < ma75) maOrder = "bear";
  const maSpread = (ma5 / ma75 - 1) * 100;
  const prevSpread = (pS / pL - 1) * 100;
  const spreadDelta = Math.abs(maSpread) - Math.abs(prevSpread);
  let higherHighs = true, lowerLows = true;
  for (let q = i - Math.min(10, i) + 1; q <= i; q++) {
    if (q < 1) continue;
    if (highs[q] <= highs[q - 1]) higherHighs = false;
    if (lows[q] >= lows[q - 1]) lowerLows = false;
  }

  return {
    maValues: { ma5: round2(ma5), ma25: round2(ma25), ma75: round2(ma75) },
    maSlopes: {
      ma5Slope: round2((ma5 / pS - 1) * 100),
      ma25Slope: round2((ma25 / pM - 1) * 100),
      ma75Slope: round2((ma75 / pL - 1) * 100),
    },
    maOrder,
    priceVsMa5: round2((close / ma5 - 1) * 100),
    priceVsMa25: round2((close / ma25 - 1) * 100),
    priceVsMa75: round2((close / ma75 - 1) * 100),
    roc5: round2(i >= 5 ? (close / closes[i - 5] - 1) * 100 : 0),
    roc20: round2(i >= 20 ? (close / closes[i - 20] - 1) * 100 : 0),
    ma5CrossMa25: detectCross(maS, maM, i, 5),
    ma25CrossMa75: detectCross(maM, maL, i, 10),
    maSpread: round2(maSpread),
    maSpreading: spreadDelta > 0.1,
    maConverging: spreadDelta < -0.1,
    higherHighs,
    lowerLows,
    volatility: round2(close > 0 ? (atr / close) * 100 : 0),
    close,
    norm: {
      windows: P.windows,
      sigmaPct: round2(sigma * 100),
      sigmaRaw: sigma,
      atr,
      zS, zM, zL, zSPrev, zMPrev, zLPrev, zMMax, zMMin,
      relSM, ageSM, prevAgeSM, relML, ageML,
      dS, dM, dL,
      spreadZ, spreadZ5, spreadZM, gapSM, gapSM5,
      highM: hiM, lowM: loM, barsSinceHighM: i - hiMi, barsSinceLowM: i - loMi,
      highL: hiL, lowL: loL, high2L: hi2L, low2L: lo2L,
      rangeHigh, rangeLow,
      flatAge, flatAge5, flatAgeL, flatAgeL5, volRatio,
      tiltL, tilt2L, tiltL5,
    },
  };
}

export function extractFeatures(
  candles: Candle[],
  idx?: number,
  windows: MAWindows = DEFAULT_WINDOWS
): PatternFeatures | null {
  if (candles.length < windows.l + K) return null;
  return featuresAt(prepareSeries(candles, windows), idx ?? candles.length - 1);
}

// ─── 判定 (どのマスか + 見本としての質) ───────────────────────────

/**
 * しきい値はすべて z (その銘柄・その窓で偶然でも出る大きさ = 1.0) の単位。
 * 日経225 × 10年 × 4時間軸の分布で確かめて決めた (scripts/pattern-lab.mts stats)。
 */
const TH = {
  FLAT_M: 0.5,    // 中期線が「横ばい」と言える帯
  FLAT_L: 0.5,    // 長期線が「横ばい」と言える帯
  TIGHT: 0.25,    // 3本の線が「重なっている」と言える開き
  DIR: 0.3,       // 「そちらを向いている」と言える最低限
  STRONG_M: 1.5,  // 中期線が強く傾いている
  STRONG_L: 1.0,  // 長期線が強く傾いている
  THRUST: 1.0,    // 短期線の強い突き上げ (突き下げ)
};

export type PatternGrade = "A" | "B" | "C";
export const GRADE_A = 72;
export const GRADE_B = 52;
export function gradeOf(quality: number): PatternGrade {
  return quality >= GRADE_A ? "A" : quality >= GRADE_B ? "B" : "C";
}

const ramp = (x: number, lo: number, hi: number): number =>
  hi === lo ? (x >= hi ? 1 : 0) : Math.max(0, Math.min(1, (x - lo) / (hi - lo)));

interface Check { label: string; w: number; v: number; must?: boolean }

function finish(id: string, checks: Check[]): { id: string; quality: number; checks: PatternCheck[] } {
  const total = checks.reduce((a, c) => a + c.w, 0);
  let q = (checks.reduce((a, c) => a + c.w * c.v, 0) / total) * 100;
  // 型の本質にあたる条件 (must) が崩れているものは、他で点を稼いでも見本にしない
  if (checks.some((c) => c.must && c.v < 0.25)) q = Math.min(q, GRADE_B - 7);
  return {
    id,
    quality: Math.round(q),
    checks: checks.map((c) => ({ label: c.label, ok: c.v >= 0.6 ? "yes" : c.v >= 0.25 ? "partly" : "no", must: !!c.must })),
  };
}

/** 「短期線が中期線の上」に見えるよう向きをそろえた特徴量。下向きの型は鏡写しで同じ式を使う */
function viewOf(n: NormFeatures, flip: boolean, close: number) {
  const g = flip ? -1 : 1;
  return {
    zS: g * n.zS, zM: g * n.zM, zL: g * n.zL,
    zSPrev: g * n.zSPrev, zMPrev: g * n.zMPrev, zLPrev: g * n.zLPrev,
    zMPeak: flip ? -n.zMMin : n.zMMax,
    ageSM: n.ageSM, prevAgeSM: n.prevAgeSM,
    mlWith: n.relML * g > 0, ageML: n.ageML,
    dS: g * n.dS, dM: g * n.dM, dL: g * n.dL,
    gapSM: g * n.gapSM, gapSM5: g * n.gapSM5,
    barsSinceExt: flip ? n.barsSinceLowM : n.barsSinceHighM,
    // 直近 m本の反対側の端 (上向きの視点なら安値) からの戻り
    offExt: (flip ? 1 - close / n.highM : close / n.lowM - 1) / ((n.sigmaRaw) * Math.sqrt(n.windows.m)),
  };
}

function classify(f: PatternFeatures): { id: string; quality: number; checks: PatternCheck[] } {
  const n = f.norm;
  const { s, m } = n.windows;
  const aS = Math.abs(n.zS), aM = Math.abs(n.zM), aL = Math.abs(n.zL);

  // ═══ 1. 横ばいの型 ═══
  const wasFlat =
    Math.abs(n.zMPrev) < TH.FLAT_M && Math.abs(n.zLPrev) < TH.FLAT_L &&
    n.spreadZ5 <= TH.TIGHT * 1.2 && n.flatAgeL5 >= m * 0.5;
  const breakUp = f.close > n.rangeHigh, breakDown = f.close < n.rangeLow;
  for (const dir of [1, -1] as const) {
    const up = dir > 0;
    if (!wasFlat || dir * n.zS < TH.THRUST || !(up ? breakUp : breakDown)) continue;
    if (dir * n.dM <= 0 || dir * n.dL <= 0) continue;
    const U = up ? "上" : "下";
    const edge = up ? n.rangeHigh : n.rangeLow;
    return finish(up ? "SW_REV1" : "SW_REV2", [
      { label: "直前まで3本の線が重なって横ばいだった", w: 25, must: true,
        v: (1 - ramp(n.spreadZ5, TH.TIGHT * 0.6, TH.TIGHT * 1.4)) * 0.5 + (1 - ramp(Math.abs(n.zMPrev), 0.2, 0.6)) * 0.5 },
      { label: "横ばいが長く続いていた (長期線も寝ていた)", w: 20, must: true, v: ramp(n.flatAgeL5, m * 0.3, m * 1.5) },
      { label: "その間、右肩上がりでも右肩下がりでもなかった", w: 15, must: true, v: 1 - ramp(Math.abs(n.tiltL5), 0.25, 0.6) },
      { label: `短期線が勢いよく${U}向き`, w: 25, must: true, v: ramp(dir * n.zS, 0.7, 2.0) },
      { label: `終値が横ばいの${up ? "上限" : "下限"}をはっきり${up ? "超えた" : "割った"}`, w: 20,
        v: ramp((dir * (f.close / edge - 1)) / n.sigmaRaw, 0, 1.5) },
      { label: "値動きが大きくなってきた", w: 10, v: ramp(n.volRatio, 0.9, 1.4) },
    ]);
  }
  const flatCore = aM < TH.FLAT_M && aL < TH.FLAT_L && n.spreadZ <= TH.TIGHT;
  if (flatCore && n.flatAgeL >= m * 0.5) {
    if (n.flatAgeL >= m * 1.5 && n.flatAge >= m * 0.6 && (aS >= 0.5 || n.volRatio <= 0.75)) {
      return finish("SW_LATE", [
        { label: "横ばいが長く続いている (長期線も寝ている)", w: 30, must: true, v: ramp(n.flatAgeL, m * 1.2, m * 2.5) },
        { label: "3本の線がほぼ重なっている", w: 25, must: true, v: 1 - ramp(n.spreadZ, TH.TIGHT * 0.5, TH.TIGHT * 1.2) },
        { label: "長い目で見ても右肩上がり・右肩下がりではない", w: 20, must: true, v: 1 - ramp(Math.abs(n.tilt2L), 0.25, 0.6) },
        { label: "値動きが小さくなっている (煮詰まり)", w: 25, v: ramp(1 - n.volRatio, 0.1, 0.4) },
        { label: "短期線が動き始めた", w: 20, v: ramp(aS, 0.3, 0.9) },
      ]);
    }
    {
      return finish("SW_MID", [
        { label: "3本の線がほぼ重なっている", w: 25, must: true, v: 1 - ramp(n.spreadZ, TH.TIGHT * 0.5, TH.TIGHT * 1.2) },
        { label: "中期線が横ばい", w: 20, must: true, v: 1 - ramp(aM, 0.15, 0.5) },
        { label: "長期線が横ばい", w: 20, must: true, v: 1 - ramp(aL, 0.2, 0.6) },
        { label: "短期線も横ばい", w: 15, v: 1 - ramp(aS, 0.3, 1.0) },
        { label: "横ばいが続いている (長期線も寝ている)", w: 20, must: true, v: ramp(n.flatAgeL, m * 0.3, m * 1.5) },
        { label: "右肩上がりでも右肩下がりでもない", w: 15, must: true, v: 1 - ramp(Math.abs(n.tiltL), 0.25, 0.6) },
      ]);
    }
  }
  const converging = n.spreadZM > 0 ? 1 - n.spreadZ / n.spreadZM : 0;
  if (aM < TH.FLAT_M && aS < 0.7 && n.spreadZ <= TH.TIGHT * 2 && (flatCore || converging >= 0.3)) {
    return finish("SW_EARLY", [
      { label: "3本の線の間隔が縮んできた", w: 30, must: true, v: flatCore ? Math.max(0.6, ramp(converging, 0.2, 0.6)) : ramp(converging, 0.2, 0.6) },
      { label: "中期線の傾きがなくなってきた", w: 25, must: true, v: 1 - ramp(aM, 0.15, 0.5) },
      { label: "短期線も方向感がない", w: 20, v: 1 - ramp(aS, 0.2, 0.7) },
      { label: "横ばいに入って間もない", w: 25, v: 1 - ramp(n.flatAge, m * 0.5, m * 1.2) },
    ]);
  }

  // ═══ 2. 向きのある型 (下向きは鏡写しで同じ式) ═══
  const flip = n.relSM < 0;
  const v = viewOf(n, flip, f.close);
  const U = flip ? "下" : "上";          // 短期線が今いる側
  const D = flip ? "上" : "下";
  const UG = flip ? "下げ" : "上げ";
  const DG = flip ? "上げ" : "下げ";
  const ext = flip ? "安値" : "高値";
  const anti = flip ? "高値" : "安値";
  const withRow = (strong: boolean) => (flip ? (strong ? "SD" : "MD") : strong ? "SU" : "MU");
  const againstRow = (strong: boolean) => (flip ? (strong ? "SU" : "MU") : strong ? "SD" : "MD");
  const E = Math.max(3, Math.round(m / 4));
  const fresh = 1 - ramp(v.ageSM, E, E + m / 2);
  const gapRatio = v.gapSM5 > 0 ? v.gapSM / v.gapSM5 : 1;

  const early = () =>
    finish(`${withRow(v.zS >= TH.THRUST && v.dM > 0)}_EARLY`, [
      { label: `クロスの前は${D}の並びが続いていた (だましのクロスではない)`, w: 20, must: true, v: ramp(v.prevAgeSM, m * 0.2, m * 0.8) },
      { label: `短期線が勢いよく${U}向き`, w: 20, must: true, v: ramp(v.zS, 0.3, 1.8) },
      { label: `直近の${anti}からはっきり${UG}た`, w: 15, must: true, v: ramp(v.offExt, 0.5, 1.4) },
      { label: `株価が長期線の${U}にある`, w: 10, v: ramp(v.dL, -0.5, 0.5) },
      { label: "新しい流れである (前からの流れの続きではない)", w: 10, v: v.mlWith ? 1 - ramp(v.ageML, m * 0.5, m * 1.5) : 1 },
      { label: `中期線も${U}向きに変わり始めた`, w: 10, v: ramp(v.zM, -0.5, 0.5) * 0.5 + ramp(v.zM - v.zMPrev, 0, 0.6) * 0.5 },
      { label: `長期線は横ばい〜${U}向き`, w: 15, must: true, v: ramp(v.zL, -0.3, 0.3) },
      { label: "クロスして間もない", w: 10, v: fresh },
    ]);
  const rev2 = () =>
    finish(`${againstRow(v.zL <= -TH.STRONG_L)}_REV2`, [
      { label: `その前にしっかり${DG}ていた (長期線がまだ${D}向き)`, w: 20, must: true, v: ramp(-v.zL, 0.15, 1.2) },
      { label: `クロスの前は${D}の並びが長く続いていた`, w: 15, must: true, v: ramp(v.prevAgeSM, m * 0.3, m) },
      { label: "クロスして間もない", w: 10, v: fresh },
      { label: `短期線が${U}向き`, w: 15, must: true, v: ramp(v.zS, 0.2, 1.5) },
      { label: `直近の${anti}からはっきり${UG}た`, w: 15, must: true, v: ramp(v.offExt, 0.5, 1.4) },
      { label: `株価が中期線の${U}にある`, w: 15, v: ramp(v.dM, 0, 0.8) },
      { label: "中期線の向きが変わり始めた", w: 10, v: ramp(v.zM - v.zMPrev, 0, 0.6) },
    ]);

  const recent = v.ageSM <= E;
  // 長期線がはっきり傾いたまま・中期線も長期線の向こうに落ちていない中での再クロスは、
  // 押し (戻り) が終わっただけ。「始まり」ではなく「継続」として扱う
  const resumed = recent && v.mlWith && v.ageML >= m && v.zL >= TH.DIR + 0.2;

  if (recent && !resumed) return v.zL <= -TH.DIR ? rev2() : early();

  if (v.mlWith && v.ageML >= Math.max(3, Math.round(m / 4))) {
    const strong = v.zL >= TH.STRONG_L && Math.max(v.zM, v.zMPeak) >= TH.STRONG_M;
    // 転換初期: 並びはそのままだが、短期線が止まり、株価が短期線の反対側に出た
    if (v.zS <= 0.2 && v.dS < 0) {
      return finish(`${withRow(strong)}_REV1`, [
        { label: `その前にしっかり${UG}ていた`, w: 20, must: true, v: ramp(Math.max(v.zL, v.zMPeak * 0.7), 0.1, 1.2) },
        { label: `中期線はまだ${U}向き`, w: 10, v: ramp(v.zM, 0, 1.0) },
        { label: `短期線が横ばい〜${D}向きに変わった`, w: 15, must: true, v: ramp(-v.zS, -0.5, 0.6) },
        { label: `少し前まで短期線は${U}向きだった`, w: 10, v: ramp(v.zSPrev, 0, 1.0) },
        { label: `株価が短期線を${D}回った`, w: 15, v: ramp(-v.dS, 0, 1.2) },
        { label: `${ext}を付けてから日が浅い`, w: 15, must: true, v: 1 - ramp(v.barsSinceExt, s * 1.5, s * 4) },
        { label: `中期線はまだ${flip ? "超えて" : "割って"}いない`, w: 15, v: ramp(v.dM, -1.0, 0) },
      ]);
    }
    // 後期: まだ進んでいるが、勢いが落ち、線の間隔が縮んできた
    const decel = v.zSPrev - v.zS;
    if (v.zSPrev > 0.3 && v.zS < 0.8 && (decel >= 0.4 || gapRatio <= 0.85) && (v.ageML >= m * 0.5 || v.dL >= 1.0)) {
      return finish(`${withRow(strong)}_LATE`, [
        { label: `長期線はまだ${U}向き`, w: 20, must: true, v: ramp(v.zL, 0, 1.2) },
        { label: "短期線の勢いが落ちてきた", w: 20, must: true, v: ramp(decel, 0.2, 1.2) },
        { label: "短期線と中期線の間隔が縮んできた", w: 20, v: ramp(1 - gapRatio, 0.05, 0.4) },
        { label: "この並びが長く続いている", w: 20, v: ramp(v.ageML, m * 0.5, m * 2) },
        { label: `長期線から大きく${U}に離れている`, w: 20, v: ramp(v.dL, 0.5, 2.0) },
      ]);
    }
    return finish(`${withRow(v.zM >= TH.STRONG_M * 0.8 && v.zL >= TH.STRONG_L)}_MID`, [
      { label: `3本が${U}から順に並んで日が経っている`, w: 15, must: true, v: ramp(v.ageML, m * 0.1, m * 0.8) },
      { label: `中期線がしっかり${U}向き`, w: 20, must: true, v: ramp(v.zM, 0.3, 1.8) },
      { label: `長期線も${U}向き`, w: 20, must: true, v: ramp(v.zL, 0, 1.2) },
      { label: `短期線も${U}向き`, w: 15, v: ramp(v.zS, -0.2, 0.8) },
      { label: `株価が中期線の${U}にある`, w: 15, must: true, v: ramp(v.dM, -0.3, 0.5) },
      { label: "線の間隔が縮んでいない", w: 15, v: ramp(gapRatio, 0.75, 1.0) },
    ]);
  }

  // 短期線は中期線を越えたが、中期線はまだ長期線の向こう側 (立ち直り / 崩れの途中)
  return v.zL <= -TH.DIR ? rev2() : early();
}

// ─── Main Detection ──────────────────────────────────────────────

const PATTERN_BY_ID = new Map(PATTERNS.map((p) => [p.id, p]));

/** 下ごしらえ済みの系列の i 本目を判定する (過去の全日を回すバッチ用) */
export function detectAt(P: PreparedSeries, i: number, timeframe: string = "daily"): DetectedPattern | null {
  const features = featuresAt(P, i);
  if (!features) return null;
  const c = classify(features);
  const pattern = PATTERN_BY_ID.get(c.id);
  if (!pattern) return null;
  return { pattern, confidence: c.quality, grade: gradeOf(c.quality), checks: c.checks, features, timeframe };
}

/**
 * 最新の足 (または idx 本目) がどのマスかを返す。
 * 返すのは1件 (confidence = 見本としての質 0-100)。足りない履歴では空。
 */
export function detectPattern(
  candles: Candle[],
  timeframe: string = "daily",
  _topN: number = 1,
  idx?: number, // 過去日の判定用。省略時は最新足
  windows?: MAWindows
): DetectedPattern[] {
  void _topN;
  const w = windows ?? DEFAULT_WINDOWS;
  if (candles.length < w.l + K) return [];
  const d = detectAt(prepareSeries(candles, w), idx ?? candles.length - 1, timeframe);
  return d ? [d] : [];
}


/**
 * Detect patterns for multiple timeframes at once.
 */
export function detectPatternMultiTimeframe(
  dailyCandles: Candle[],
  weeklyCandles: Candle[],
  monthlyCandles: Candle[]
): Record<string, DetectedPattern[]> {
  const result: Record<string, DetectedPattern[]> = {};

  if (dailyCandles.length >= 80) {
    result.daily = detectPattern(dailyCandles, "daily");
  }
  if (weeklyCandles.length >= 57) {
    result.weekly = detectPattern(weeklyCandles, "weekly", 1, undefined, { s: 13, m: 26, l: 52 });
  }
  if (monthlyCandles.length >= 65) {
    result.monthly = detectPattern(monthlyCandles, "monthly", 1, undefined, { s: 12, m: 36, l: 60 });
  }

  return result;
}

/**
 * Convert daily candles to weekly candles.
 */
export function toWeeklyCandles(dailyCandles: Candle[]): Candle[] {
  if (dailyCandles.length === 0) return [];

  const weeks: Candle[] = [];
  let current: Candle | null = null;

  let currentWeek = "";
  for (const c of dailyCandles) {
    const dateStr = typeof c.time === "string" ? c.time : new Date(c.time * 1000).toISOString().slice(0, 10);
    // その週の月曜の日付を週の名前にする。月曜が祝日でも火曜から新しい週が始まる
    // (以前は「月曜が来たら新しい週」だったので、祝日の週が前の週に吸収されて2週分の足になっていた)
    const d = new Date(dateStr + "T00:00:00Z");
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    const week = d.toISOString().slice(0, 10);

    if (!current || week !== currentWeek) {
      if (current) weeks.push(current);
      current = { ...c, time: dateStr };
      currentWeek = week;
    } else if (current) {
      current.high = Math.max(current.high, c.high);
      current.low = Math.min(current.low, c.low);
      current.close = c.close;
      current.volume += c.volume;
    }
  }
  if (current) weeks.push(current);

  return weeks;
}

/**
 * Convert daily candles to monthly candles.
 */
export function toMonthlyCandles(dailyCandles: Candle[]): Candle[] {
  if (dailyCandles.length === 0) return [];

  const months: Candle[] = [];
  let current: Candle | null = null;
  let currentMonth = "";

  for (const c of dailyCandles) {
    const dateStr = typeof c.time === "string" ? c.time : new Date(c.time * 1000).toISOString().slice(0, 10);
    const month = dateStr.slice(0, 7); // YYYY-MM

    if (month !== currentMonth) {
      if (current) months.push(current);
      current = { ...c, time: dateStr };
      currentMonth = month;
    } else if (current) {
      current.high = Math.max(current.high, c.high);
      current.low = Math.min(current.low, c.low);
      current.close = c.close;
      current.volume += c.volume;
    }
  }
  if (current) months.push(current);

  return months;
}

// ─── Pattern Grid Helper ─────────────────────────────────────────

const DIRECTION_ORDER: PatternDirection[] = [
  "strong_up", "mild_up", "sideways", "mild_down", "strong_down",
];
const PHASE_ORDER: PatternPhase[] = [
  "early", "mid", "late", "reversal_early", "reversal_mid",
];

export const DIRECTION_LABELS: Record<PatternDirection, string> = {
  strong_up: "上昇",
  mild_up: "やや上昇",
  sideways: "横ばい",
  mild_down: "やや下降",
  strong_down: "下降",
};

export const PHASE_LABELS: Record<PatternPhase, string> = {
  early: "初期",
  mid: "中期",
  late: "後期",
  reversal_early: "転換初期",
  reversal_mid: "転換中期",
};

// ─── Pattern Transition Predictions ──────────────────────────────

export interface PatternTransition {
  fromId: string;
  toId: string;
  toLabel: string;
  signal: "buy" | "sell" | "neutral" | "watch";
  triggerConditions: string[];  // human-readable conditions
  triggerKeys: string[];        // machine-checkable key metrics
  probability: "high" | "medium" | "low";
}

/**
 * Get predicted next patterns and their trigger conditions
 * for a given current pattern.
 */
export function getPatternTransitions(currentId: string): PatternTransition[] {
  const transitions: Record<string, PatternTransition[]> = {
    // === 上昇系 ===
    SU_EARLY: [
      {
        fromId: "SU_EARLY", toId: "SU_MID", toLabel: "上昇中期",
        signal: "buy",
        triggerConditions: ["MA25もMA75を上抜け（パーフェクトオーダー完成）", "MA5/MA25/MA75が全て上向き"],
        triggerKeys: ["maOrder=bull", "ma25Slope>0.3"],
        probability: "high",
      },
      {
        fromId: "SU_EARLY", toId: "MU_REV1", toLabel: "やや上昇→転換初期",
        signal: "watch",
        triggerConditions: ["MA5の傾きが鈍化し横ばいに", "出来高が減少"],
        triggerKeys: ["ma5Slope<0.3", "maConverging"],
        probability: "medium",
      },
    ],
    SU_MID: [
      {
        fromId: "SU_MID", toId: "SU_LATE", toLabel: "上昇後期",
        signal: "watch",
        triggerConditions: ["MA5の上昇角度が緩やかに", "MA間の乖離が縮小し始める"],
        triggerKeys: ["ma5Slope declining", "maConverging"],
        probability: "high",
      },
      {
        fromId: "SU_MID", toId: "SU_REV1", toLabel: "上昇→転換初期",
        signal: "watch",
        triggerConditions: ["MA5が横ばいに転換", "価格がMA5を下回る"],
        triggerKeys: ["ma5Slope<0.3", "priceVsMa5<0"],
        probability: "medium",
      },
    ],
    SU_LATE: [
      {
        fromId: "SU_LATE", toId: "SU_REV1", toLabel: "上昇→転換初期",
        signal: "sell",
        triggerConditions: ["MA5がフラット〜下向きに転換", "価格がMA5を明確に下回る"],
        triggerKeys: ["ma5Slope<0", "priceVsMa5<-1"],
        probability: "high",
      },
      {
        fromId: "SU_LATE", toId: "SU_MID", toLabel: "上昇中期（再加速）",
        signal: "buy",
        triggerConditions: ["新高値更新で出来高増加", "MA5の傾きが再び急上昇"],
        triggerKeys: ["ma5Slope>1.5", "higherHighs"],
        probability: "low",
      },
    ],
    SU_REV1: [
      {
        fromId: "SU_REV1", toId: "SU_REV2", toLabel: "上昇→転換中期",
        signal: "sell",
        triggerConditions: ["MA5がMA25をデッドクロス", "価格がMA25を下回る"],
        triggerKeys: ["ma5CrossMa25=dead", "priceVsMa25<0"],
        probability: "high",
      },
      {
        fromId: "SU_REV1", toId: "SU_MID", toLabel: "上昇中期（押し目完了）",
        signal: "buy",
        triggerConditions: ["MA5が再び上昇に転換", "価格がMA5を上回り反発"],
        triggerKeys: ["ma5Slope>0.5", "priceVsMa5>0"],
        probability: "medium",
      },
    ],
    SU_REV2: [
      {
        fromId: "SU_REV2", toId: "MD_EARLY", toLabel: "やや下降初期",
        signal: "sell",
        triggerConditions: ["MA25も下向きに転換", "価格がMA75を下回る"],
        triggerKeys: ["ma25Slope<0", "priceVsMa75<0"],
        probability: "high",
      },
      {
        fromId: "SU_REV2", toId: "SW_EARLY", toLabel: "横ばい初期",
        signal: "neutral",
        triggerConditions: ["MA5/MA25/MA75が収束", "ボラティリティが低下"],
        triggerKeys: ["maSpread<1", "volatility<1.5"],
        probability: "medium",
      },
    ],

    // === 横ばい系 ===
    SW_MID: [
      {
        fromId: "SW_MID", toId: "SW_REV1", toLabel: "横ばい→上放れ初期",
        signal: "buy",
        triggerConditions: ["MA5が急上昇でMA25/MA75から上方乖離", "出来高を伴った陽線で上放れ"],
        triggerKeys: ["ma5Slope>0.5", "roc5>1"],
        probability: "medium",
      },
      {
        fromId: "SW_MID", toId: "SW_REV2", toLabel: "横ばい→下放れ初期",
        signal: "sell",
        triggerConditions: ["MA5が急下降でMA25/MA75から下方乖離", "出来高を伴った陰線で下放れ"],
        triggerKeys: ["ma5Slope<-0.5", "roc5<-1"],
        probability: "medium",
      },
    ],
    SW_LATE: [
      {
        fromId: "SW_LATE", toId: "SW_REV1", toLabel: "横ばい→上放れ初期",
        signal: "buy",
        triggerConditions: ["価格がレンジ上限を突破", "MA5が明確に上向きに"],
        triggerKeys: ["ma5Slope>0.5", "priceVsMa75>1"],
        probability: "medium",
      },
      {
        fromId: "SW_LATE", toId: "SW_REV2", toLabel: "横ばい→下放れ初期",
        signal: "sell",
        triggerConditions: ["価格がレンジ下限を割る", "MA5が明確に下向きに"],
        triggerKeys: ["ma5Slope<-0.5", "priceVsMa75<-1"],
        probability: "medium",
      },
    ],
    SW_REV1: [
      {
        fromId: "SW_REV1", toId: "SU_EARLY", toLabel: "上昇初期",
        signal: "buy",
        triggerConditions: ["MA5がMA25をゴールデンクロス", "出来高増加で上昇が本格化"],
        triggerKeys: ["ma5CrossMa25=golden", "roc5>2"],
        probability: "high",
      },
    ],
    SW_REV2: [
      {
        fromId: "SW_REV2", toId: "SD_EARLY", toLabel: "下降初期",
        signal: "sell",
        triggerConditions: ["MA5がMA25をデッドクロス", "出来高増加で下落が本格化"],
        triggerKeys: ["ma5CrossMa25=dead", "roc5<-2"],
        probability: "high",
      },
    ],

    // === 下降系 ===
    SD_EARLY: [
      {
        fromId: "SD_EARLY", toId: "SD_MID", toLabel: "下降中期",
        signal: "sell",
        triggerConditions: ["MA5<MA25<MA75の逆パーフェクトオーダー完成", "全MAが下向き"],
        triggerKeys: ["maOrder=bear", "ma25Slope<-0.3"],
        probability: "high",
      },
    ],
    SD_MID: [
      {
        fromId: "SD_MID", toId: "SD_LATE", toLabel: "下降後期",
        signal: "watch",
        triggerConditions: ["MA5の下落角度が緩やかに", "MA間の乖離が縮小"],
        triggerKeys: ["ma5Slope flattening", "maConverging"],
        probability: "high",
      },
      {
        fromId: "SD_MID", toId: "SD_REV1", toLabel: "下降→転換初期",
        signal: "watch",
        triggerConditions: ["MA5が横ばい〜上向きに転換", "価格がMA5を上回る"],
        triggerKeys: ["ma5Slope>0", "priceVsMa5>0"],
        probability: "medium",
      },
    ],
    SD_LATE: [
      {
        fromId: "SD_LATE", toId: "SD_REV1", toLabel: "下降→転換初期",
        signal: "buy",
        triggerConditions: ["MA5がフラット〜上向きに転換", "セリングクライマックス後の反発"],
        triggerKeys: ["ma5Slope>0", "roc5>0"],
        probability: "high",
      },
    ],
    SD_REV1: [
      {
        fromId: "SD_REV1", toId: "SD_REV2", toLabel: "下降→転換中期",
        signal: "buy",
        triggerConditions: ["MA5がMA25をゴールデンクロス！", "価格がMA25を上回る"],
        triggerKeys: ["ma5CrossMa25=golden", "priceVsMa25>0"],
        probability: "high",
      },
      {
        fromId: "SD_REV1", toId: "SD_MID", toLabel: "下降中期（戻り失敗）",
        signal: "sell",
        triggerConditions: ["MA5が再び下向きに", "価格がMA5を下回り再下落"],
        triggerKeys: ["ma5Slope<-0.3", "priceVsMa5<0"],
        probability: "medium",
      },
    ],
    SD_REV2: [
      {
        fromId: "SD_REV2", toId: "SU_EARLY", toLabel: "上昇初期（トレンド転換確定）",
        signal: "buy",
        triggerConditions: ["MA25も上向きに転換", "MA75が横ばいに"],
        triggerKeys: ["ma25Slope>0", "ma75Slope>-0.3"],
        probability: "high",
      },
      {
        fromId: "SD_REV2", toId: "SW_EARLY", toLabel: "横ばい初期",
        signal: "neutral",
        triggerConditions: ["3本のMAが収束", "方向感が失われる"],
        triggerKeys: ["maSpread<1", "volatility<1.5"],
        probability: "medium",
      },
    ],

    // === やや上昇系 ===
    MU_MID: [
      {
        fromId: "MU_MID", toId: "SU_MID", toLabel: "上昇中期（加速）",
        signal: "buy",
        triggerConditions: ["MA5の傾きが急上昇", "出来高増加で上昇加速"],
        triggerKeys: ["ma5Slope>1.5", "roc5>3"],
        probability: "medium",
      },
      {
        fromId: "MU_MID", toId: "MU_LATE", toLabel: "やや上昇後期",
        signal: "neutral",
        triggerConditions: ["3本のMAが接近", "上昇の勢いが弱まる"],
        triggerKeys: ["maConverging", "ma5Slope declining"],
        probability: "high",
      },
    ],

    // === やや下降系 ===
    MD_MID: [
      {
        fromId: "MD_MID", toId: "SD_MID", toLabel: "下降中期（加速）",
        signal: "sell",
        triggerConditions: ["MA5の傾きが急下降", "出来高増加で下落加速"],
        triggerKeys: ["ma5Slope<-1.5", "roc5<-3"],
        probability: "medium",
      },
      {
        fromId: "MD_MID", toId: "MD_REV1", toLabel: "やや下降→転換初期",
        signal: "watch",
        triggerConditions: ["MA5がフラット化", "下落モメンタムの減速"],
        triggerKeys: ["ma5Slope>-0.3", "roc5>0"],
        probability: "high",
      },
    ],
    MD_REV1: [
      {
        fromId: "MD_REV1", toId: "MD_REV2", toLabel: "やや下降→転換中期",
        signal: "buy",
        triggerConditions: ["MA5がMA25をゴールデンクロス", "反転の確認"],
        triggerKeys: ["ma5CrossMa25=golden", "priceVsMa25>0"],
        probability: "high",
      },
    ],
    MD_REV2: [
      {
        fromId: "MD_REV2", toId: "MU_EARLY", toLabel: "やや上昇初期",
        signal: "buy",
        triggerConditions: ["MA25も上向きに", "上昇トレンドの確立"],
        triggerKeys: ["ma25Slope>0", "maOrder approaching bull"],
        probability: "high",
      },
    ],
  };

  return transitions[currentId] ?? [];
}

/**
 * Evaluate how close we are to each predicted transition.
 * Returns 0-100 proximity score for each transition.
 */
export function evaluateTransitionProximity(
  features: PatternFeatures,
  transition: PatternTransition
): number {
  let score = 0;
  let checks = 0;

  for (const key of transition.triggerKeys) {
    checks++;
    if (key.includes("maOrder=bull") && features.maOrder === "bull") score++;
    else if (key.includes("maOrder=bear") && features.maOrder === "bear") score++;
    else if (key.includes("ma5CrossMa25=golden") && features.ma5CrossMa25 === "golden") score++;
    else if (key.includes("ma5CrossMa25=dead") && features.ma5CrossMa25 === "dead") score++;
    else if (key.includes("maConverging") && features.maConverging) score++;
    else if (key.includes("ma5Slope>") && features.maSlopes.ma5Slope > parseThreshold(key)) score++;
    else if (key.includes("ma5Slope<") && features.maSlopes.ma5Slope < parseThreshold(key)) score++;
    else if (key.includes("ma25Slope>") && features.maSlopes.ma25Slope > parseThreshold(key)) score++;
    else if (key.includes("ma25Slope<") && features.maSlopes.ma25Slope < parseThreshold(key)) score++;
    else if (key.includes("priceVsMa5>") && features.priceVsMa5 > parseThreshold(key)) score++;
    else if (key.includes("priceVsMa5<") && features.priceVsMa5 < parseThreshold(key)) score++;
    else if (key.includes("priceVsMa25>") && features.priceVsMa25 > parseThreshold(key)) score++;
    else if (key.includes("priceVsMa25<") && features.priceVsMa25 < parseThreshold(key)) score++;
    else if (key.includes("priceVsMa75<") && features.priceVsMa75 < parseThreshold(key)) score++;
    else if (key.includes("priceVsMa75>") && features.priceVsMa75 > parseThreshold(key)) score++;
    else if (key.includes("roc5>") && features.roc5 > parseThreshold(key)) score++;
    else if (key.includes("roc5<") && features.roc5 < parseThreshold(key)) score++;
    else if (key.includes("maSpread<") && Math.abs(features.maSpread) < parseThreshold(key)) score++;
    else if (key.includes("volatility<") && features.volatility < parseThreshold(key)) score++;
    else if (key.includes("higherHighs") && features.higherHighs) score++;
    // Fuzzy matches for descriptive keys
    else if (key.includes("flattening") || key.includes("declining")) {
      // approximate check
      score += 0.5;
    }
  }

  return checks > 0 ? Math.round((score / checks) * 100) : 0;
}

function parseThreshold(key: string): number {
  const match = key.match(/[<>]=?([-\d.]+)/);
  return match ? parseFloat(match[1]) : 0;
}

/**
 * Get pattern by grid position (row, col).
 */
export function getPatternByGrid(row: number, col: number): PatternInfo | undefined {
  const dir = DIRECTION_ORDER[row];
  const phase = PHASE_ORDER[col];
  if (!dir || !phase) return undefined;
  return PATTERNS.find((p) => p.direction === dir && p.phase === phase);
}

/**
 * Build 5×5 pattern grid (direction × phase) for display.
 */
export function buildPatternGrid(): (PatternInfo | undefined)[][] {
  return DIRECTION_ORDER.map((_, row) =>
    PHASE_ORDER.map((_, col) => getPatternByGrid(row, col))
  );
}
