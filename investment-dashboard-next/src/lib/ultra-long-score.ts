/**
 * 🗻 超長期ランキング — 「10年持てる資格」の採点 (2026-09-25 ユーザー要望)
 *
 * 短期・中期・長期のランキングは値動き (テクニカル) の採点。
 * 10年以上を見据えるなら測るものが変わる: 値動きではなく【耐久性】。
 *
 * 採点の思想 (合計100):
 *   財務の堅さ 30 — ネットキャッシュ・負債比率・流動比率。10年の間に来る不況を生き残れるか
 *   収益力     25 — ROE と営業利益率。稼ぐ力が構造的か
 *   成長の持続 15 — 売上成長。急成長より「続く成長」を評価 (25%超は過熱として減点)
 *   還元の余地 15 — 配当があり、配当性向が低い = 増配の余地
 *   価格の常識 15 — PER・PBR が常識の範囲。安すぎ (罠) も高すぎ (熱狂) も減点
 *
 * 関門 (1つでも引っかかると資格なし = ランク外):
 *   赤字 / ROE がマイナス / 時価総額が小さい (JP 1,000億円・US 10億ドル未満) /
 *   上場が浅い🔰 / 信用が偏っている🗼
 *
 * 正直な注記: これは【耐久性の資格リスト】であって「10年後に上がる予測」ではない。
 * 10年の実測で検証することは、この仕組みの寿命の中では不可能。
 * 事業の質 (競争優位・経営) は数字に出ない部分が大きく、ここでは測れない → 精読で補う。
 */

export interface UltraInput {
  ticker: string;
  market: "JP" | "US";
  marketCap: number | null;
  trailingPE: number | null;
  pbr: number | null;
  roe: number | null;              // %
  operatingMargin: number | null;  // %
  debtToEquity: number | null;     // % (Yahoo は 115 = 1.15倍)
  currentRatio: number | null;
  netCash: number | null;
  revenueGrowth: number | null;    // %
  epsTrailing: number | null;
  dividendYield: number | null;    // %
  payoutRatio: number | null;      // %
  young?: boolean;                 // 🔰 上場浅い
  crowded?: boolean;               // 🗼 信用回転限界
  sector?: string | null;          // Yahoo のセクター名 (金融は財務指標の意味が違うため別扱い)
}

export interface UltraGrades {
  finance: number;   // /30
  quality: number;   // /25
  growth: number;    // /15
  payout: number;    // /15
  price: number;     // /15
}

export interface UltraResult {
  score: number | null;            // 関門落ちは null
  grades: UltraGrades | null;
  failedGates: string[];
  notes: string[];                 // 加点/減点の根拠 (短文)
}

/**
 * v2 (2026-09-28): 最終スコア = いまの体力 (5因子100点を半分に圧縮) 50 + 時間の証拠 50
 * いまの体力だけだと「無借金で稼いでいる若い会社」が「30年減配なしで3つの危機をくぐった会社」に
 * 勝ってしまう。10年預けるなら後者の情報のほうが重い、というユーザーの方針。
 */
export function combineUltra(current: number, evidenceTotal: number): number {
  return Math.round(current * 0.5 + evidenceTotal);
}

const MIN_CAP: Record<UltraInput["market"], number> = { JP: 1e11, US: 1e9 };

export function scoreUltraLong(f: UltraInput): UltraResult {
  const failed: string[] = [];
  if (f.epsTrailing != null && f.epsTrailing <= 0) failed.push("赤字");
  if (f.roe != null && f.roe < 0) failed.push("ROEマイナス");
  if (f.marketCap != null && f.marketCap < MIN_CAP[f.market]) failed.push(f.market === "JP" ? "時価総額1,000億円未満" : "時価総額10億ドル未満");
  if (f.marketCap == null) failed.push("時価総額不明");
  if (f.young) failed.push("上場が浅い🔰");
  if (f.crowded) failed.push("信用が偏っている🗼");
  if (failed.length > 0) return { score: null, grades: null, failedGates: failed, notes: [] };

  const notes: string[] = [];

  // 財務の堅さ /30
  let finance = 0;
  if (f.netCash != null && f.netCash > 0) { finance += 22; notes.push("ネットキャッシュ (無借金相当)"); }
  else if (f.debtToEquity != null) {
    if (f.debtToEquity <= 50) { finance += 16; notes.push(`D/E ${f.debtToEquity.toFixed(0)}% — 低い`); }
    else if (f.debtToEquity <= 100) { finance += 9; }
    else if (f.debtToEquity <= 200) { finance += 4; notes.push(`D/E ${f.debtToEquity.toFixed(0)}% — 重い`); }
    else notes.push(`D/E ${f.debtToEquity.toFixed(0)}% — 非常に重い`);
  } else finance += 8;
  if (f.currentRatio != null) {
    if (f.currentRatio >= 1.5) finance += 8;
    else if (f.currentRatio >= 1.0) finance += 4;
    else notes.push(`流動比率 ${f.currentRatio.toFixed(2)} — 短期の資金繰りに余裕なし`);
  } else finance += 4;
  finance = Math.min(30, finance);
  // 金融 (銀行・証券・保険) は「総現金−総負債」も D/E も事業会社と意味が違う
  // (預金や保険負債が負債に載る)。初回実測 (2026-09-25) で GS/MS/RJF が財務満点で
  // 上位を占めたため、財務の配点を半分に抑えて事業会社と並べる。
  if (f.sector && /financial/i.test(f.sector)) {
    finance = Math.min(finance, 15);
    notes.push("金融 — 財務指標は事業会社と比べられないため財務点を半分に");
  }
  // 販売金融 (ローン・リース) を抱える自動車メーカーも同じ問題を持つ:
  // トヨタの負債44兆円の大半はトヨタファイナンシャルの資金で、裏に債権がある。
  // 「総現金−総負債」ではトヨタ 8/30 ・スズキ 30/30 と読めてしまう (2026-09-25 実測)。
  // 負債が重いと出た自動車メーカーは財務点を中立の15に固定する。
  if (f.sector && /auto/i.test(f.sector) && f.netCash != null && f.netCash < 0 && (f.debtToEquity ?? 0) > 100) {
    finance = 15;
    notes.push("販売金融の負債を含むため財務点は中立の15 (事業会社の借金とは性質が違う)");
  }

  // 収益力 /25
  let quality = 0;
  if (f.roe != null) {
    if (f.roe >= 15) { quality += 18; notes.push(`ROE ${f.roe.toFixed(1)}% — 高い`); }
    else if (f.roe >= 10) quality += 13;
    else if (f.roe >= 7) quality += 8;
    else { quality += 3; notes.push(`ROE ${f.roe.toFixed(1)}% — 低い`); }
  } else quality += 6;
  if (f.operatingMargin != null) {
    if (f.operatingMargin >= 15) quality += 7;
    else if (f.operatingMargin >= 8) quality += 4;
    else if (f.operatingMargin > 0) quality += 2;
  } else quality += 3;
  quality = Math.min(25, quality);

  // 成長の持続 /15 — 「続く成長」を評価。急成長は10年物差しでは過熱
  let growth = 6;
  if (f.revenueGrowth != null) {
    const g = f.revenueGrowth;
    if (g >= 3 && g <= 25) growth = 15;
    else if (g > 25) { growth = 10; notes.push(`売上成長 ${g.toFixed(0)}% — 速すぎて10年の物差しでは過熱扱い`); }
    else if (g >= 0) growth = 8;
    else { growth = 3; notes.push(`売上 ${g.toFixed(1)}% — 減収`); }
  }

  // 還元の余地 /15
  let payout = 0;
  if (f.dividendYield != null && f.dividendYield > 0) {
    payout += 6;
    if (f.dividendYield >= 2) payout += 3;
    if (f.payoutRatio != null) {
      if (f.payoutRatio < 40) { payout += 6; notes.push(`配当性向 ${f.payoutRatio.toFixed(0)}% — 増配の余地大`); }
      else if (f.payoutRatio < 60) payout += 3;
      else if (f.payoutRatio >= 100) notes.push(`配当性向 ${f.payoutRatio.toFixed(0)}% — 利益以上に払っている`);
    } else payout += 2;
  } else notes.push("無配");
  payout = Math.min(15, payout);

  // 価格の常識 /15
  let price = 0;
  if (f.trailingPE != null) {
    if (f.trailingPE >= 6 && f.trailingPE <= 25) price += 8;
    else if (f.trailingPE > 25 && f.trailingPE <= 40) { price += 4; notes.push(`PER ${f.trailingPE.toFixed(1)} — 期待が乗っている`); }
    else if (f.trailingPE > 40) notes.push(`PER ${f.trailingPE.toFixed(0)} — 熱狂域`);
    else { price += 3; notes.push(`PER ${f.trailingPE.toFixed(1)} — 安すぎる (理由があるかも)`); }
  }
  if (f.pbr != null) {
    if (f.pbr >= 0.6 && f.pbr <= 3) price += 7;
    else if (f.pbr > 3 && f.pbr <= 6) price += 3;
    else if (f.pbr < 0.6) { price += 2; notes.push(`PBR ${f.pbr.toFixed(2)} — 解散価値割れ (市場が疑っている)`); }
  }
  price = Math.min(15, price);

  const score = finance + quality + growth + payout + price;
  return { score, grades: { finance, quality, growth, payout, price }, failedGates: [], notes: notes.slice(0, 4) };
}
