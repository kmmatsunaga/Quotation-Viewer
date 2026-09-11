"use client";

/**
 * 🔰🗼 入口検問バッジ (ティアフォー事件 2026-09-11 の教訓)
 *
 * 「形はきれいでもイナゴタワーの上」を買う前に見えるようにする。
 *  🔰 上場が浅い (履歴60日未満で特徴量にすら入っていない、または1年未満)
 *  🗼 信用買いが偏っている (貸借倍率15倍以上 or 回転限界8日以上)
 *  ❓ 需給データなし (検証不能そのものが警告)
 *
 * 使い方: useRiskFlags(tickers) でまとめて取得し、<RiskFlagBadges flags={...}/> を
 * 銘柄カードに置く。データが取れない時は何も出さない (壊れない)。
 */

import { useEffect, useState } from "react";

export interface RiskFlags {
  ticker: string;
  daysListed: number | null;
  young: boolean;
  ratio: number | null;
  loanDaysToCover: number | null;
  crowded: boolean;
  noSupplyData: boolean;
}

const MONO = { fontFamily: "'JetBrains Mono', monospace" };

export function useRiskFlags(tickers: string[]): Map<string, RiskFlags> {
  const [flags, setFlags] = useState<Map<string, RiskFlags>>(new Map());
  const key = tickers.slice().sort().join(",");
  useEffect(() => {
    if (!key) { setFlags(new Map()); return; }
    let dead = false;
    (async () => {
      try {
        // URLが長くなりすぎないよう300件に制限 (API側の上限と同じ)
        const res = await fetch(`/api/stocks/risk-flags?tickers=${key.split(",").slice(0, 300).join(",")}`);
        if (!res.ok) return;
        const j = await res.json();
        if (!j.ok || dead) return;
        setFlags(new Map((j.flags as RiskFlags[]).map((f) => [f.ticker, f])));
      } catch { /* 検問が落ちても画面は動く */ }
    })();
    return () => { dead = true; };
  }, [key]);
  return flags;
}

export default function RiskFlagBadges({ f, size = "sm" }: { f: RiskFlags | undefined; size?: "sm" | "md" }) {
  if (!f) return null;
  const badges: { icon: string; label: string; title: string; color: string }[] = [];
  if (f.young) {
    badges.push({
      icon: "🔰",
      label: f.daysListed == null ? "上場浅" : `上場${f.daysListed}日`,
      title: f.daysListed == null
        ? "履歴60日未満 — 特徴量・パターン・需給の全検証が効かない銘柄 (ティアフォーはここにいた)"
        : `データ初出から${f.daysListed}日 — 値幅の相場観がまだ共有されていない`,
      color: "#ffb000",
    });
  }
  if (f.crowded) {
    badges.push({
      icon: "🗼",
      label: f.ratio != null && f.ratio >= 15 ? `貸借${f.ratio}倍` : `回転${f.loanDaysToCover}日`,
      title: `信用買いが偏っている (貸借倍率${f.ratio ?? "—"}倍 / 回転限界${f.loanDaysToCover ?? "—"}日) — 上値は将来の売り圧力`,
      color: "#ff3b6b",
    });
  } else if (f.noSupplyData && !f.young) {
    badges.push({
      icon: "❓",
      label: "需給データなし",
      title: "貸借データが無く需給を検証できない — 検証不能も警告のうち",
      color: "#8a9aba",
    });
  }
  if (badges.length === 0) return null;
  const fs = size === "sm" ? "8px" : "10px";
  return (
    <span className="inline-flex gap-1 align-middle">
      {badges.map((b) => (
        <span key={b.icon} title={b.title}
          className="px-1 py-0.5 rounded-sm font-bold whitespace-nowrap"
          style={{ ...MONO, fontSize: fs, background: `${b.color}22`, color: b.color, border: `1px solid ${b.color}55` }}>
          {b.icon}{b.label}
        </span>
      ))}
    </span>
  );
}
