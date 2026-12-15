/**
 * 🎯 おすすめの「出口の目安」(2026-12-15 ユーザー要望)
 *
 * 推薦時の株価から機械的に引く。数字を決めるのはユーザーで、これは出発点。
 * 根拠は過去の推薦に 90 通りの出口を総当たりで当てた検証 (scripts/recommend-exit-sim.mts、
 * 翌営業日の寄りで買う・同日に両方触れたら撤退が先・保有中は買い増さない・コスト未控除):
 *   ⚡短期: +10% / −10% / 10営業日 → 661 回で 1 回 +3.3%、同じ関門のランダム選抜との差 +2.8%
 *           (t=8.6。2026-10 以降だけでも +2.9% / 差 +2.9%)。利確 8〜15%・撤退 8〜15% はどれもほぼ同じ
 *   🌱中期: +8% / −8% / 10営業日 → 1 回 +1.1%、差 +1.4% (t≈1.6 = 偶然と区別できない)
 * どちらも一番効くのは期限 (短期も 40 営業日持つと −1.9%)。
 * 🏔長期・清原式は値幅でなく前提が崩れたかで降りるので、線は出さない。
 */
import { addBusinessDays, jstToday } from "./play-card";

export const RECOMMEND_EXIT_RULE: Record<string, { tp: number; sl: number; days: number }> = {
  short: { tp: 10, sl: 10, days: 10 },
  mid: { tp: 8, sl: 8, days: 10 },
};

export interface RecommendExit {
  tp: number; sl: number;       // 株価
  tpPct: number; slPct: number; // %
  deadline: string;             // YYYY-MM-DD (祝日は数えない)
  expired: boolean;
}

export function recommendExit(price: number | null | undefined, market: string, date: string, horizon: string): RecommendExit | null {
  const rule = RECOMMEND_EXIT_RULE[horizon];
  if (!rule || price == null || !(price > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const r = (v: number) => (market === "US" ? Math.round(v * 100) / 100 : v >= 1000 ? Math.round(v) : Math.round(v * 10) / 10);
  const deadline = addBusinessDays(date, rule.days);
  return {
    tp: r(price * (1 + rule.tp / 100)), sl: r(price * (1 - rule.sl / 100)),
    tpPct: rule.tp, slPct: rule.sl, deadline, expired: deadline < jstToday(),
  };
}
