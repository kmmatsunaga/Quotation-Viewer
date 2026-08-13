"use client";

/**
 * 📦 箱往復スクリーナー
 *
 * 「同じような値動きを繰り返していて、いまもその中にいる銘柄」を並べる。
 *
 * ⚠ この画面の位置づけ (検証結果に基づく、2026-08-13):
 *    ・箱の継続性は【本物】: 関門通過銘柄は次の60営業日を箱の中で過ごす割合が
 *      統制群より +10.9ポイント高い (t=5.22、独立基準日11回)。
 *    ・ただし【下端で買う優位は無い】: 統制群比 -1.67% (t=-1.31)。
 *    → よってこれは「儲かる銘柄リスト」ではなく【値動きの地図】として出す。
 *      売買シグナルとして表示しない。文言でもそれを明示する。
 */

import { useEffect, useState } from "react";

const MONO = { fontFamily: "'JetBrains Mono', monospace" };

interface Loop {
  ticker: string; name: string; sector: string | null;
  low: number; high: number; widthPct: number; containedPct: number;
  roundTrips: number; amplitudeCv: number | null; durationCv: number | null;
  meanLegPct: number | null; meanLegDays: number | null;
  driftBoxes: number; nowPos: number; daysSinceLastTouch: number | null;
  lastTouch: "low" | "high" | null; inLoop: boolean; loopScore: number;
}
interface Data {
  ok: boolean; empty?: boolean; note?: string;
  asOf?: string; lookbackDays?: number;
  inLoop?: Loop[]; broke?: Loop[];
  counts?: { evaluated: number; passed: number; inLoop: number; broke: number };
}

/** 箱の中の位置を横棒で描く */
function BoxBar({ pos }: { pos: number }) {
  const clamped = Math.max(-20, Math.min(120, pos));
  return (
    <div className="relative h-4 rounded" style={{ background: "rgba(255,255,255,0.05)", minWidth: 120 }}>
      {/* 箱の本体 */}
      <div className="absolute inset-y-0 rounded" style={{ left: "16.6%", right: "16.6%", background: "rgba(0,240,255,0.10)", border: "1px solid rgba(0,240,255,0.25)" }} />
      {/* 現在位置 (箱の 0-100% を 16.6-83.3% に写す) */}
      <div
        className="absolute top-0 bottom-0 w-[2px]"
        style={{
          left: `${16.6 + (clamped / 100) * 66.7}%`,
          background: pos < 25 ? "#4ade80" : pos > 100 ? "#facc15" : pos > 75 ? "#f87171" : "var(--color-accent, #00f0ff)",
        }}
      />
    </div>
  );
}

function Row({ p }: { p: Loop }) {
  return (
    <div className="grid grid-cols-[1fr_auto] gap-3 py-2 border-b border-white/5 items-center">
      <div className="min-w-0">
        <div className="flex items-baseline gap-2 flex-wrap">
          <span className="font-semibold text-[13px] truncate">{p.name}</span>
          <span className="text-[10px] text-[var(--color-text-secondary)]" style={MONO}>{p.ticker}</span>
          {p.sector && <span className="text-[10px] text-[var(--color-text-secondary)] opacity-70">{p.sector}</span>}
        </div>
        <div className="text-[11px] text-[var(--color-text-secondary)] mt-0.5" style={MONO}>
          箱 {Math.round(p.low).toLocaleString()}〜{Math.round(p.high).toLocaleString()}円 (幅{p.widthPct}%)
          <span className="ml-2">2年で{p.roundTrips}往復</span>
          <span className="ml-2">片道 平均{p.meanLegPct}% / {p.meanLegDays}日</span>
        </div>
        <div className="text-[10px] text-[var(--color-text-secondary)] opacity-70 mt-0.5">
          振れ幅の揃い {p.amplitudeCv}（小さいほど同じ動きの反復）
          ・箱に収まった日 {p.containedPct}%
          ・傾き {p.driftBoxes >= 0 ? "+" : ""}{p.driftBoxes}箱
          {p.daysSinceLastTouch != null && <>・{p.lastTouch === "low" ? "下端" : "上端"}から{p.daysSinceLastTouch}日</>}
        </div>
      </div>
      <div className="text-right shrink-0" style={{ width: 150 }}>
        <BoxBar pos={p.nowPos} />
        <div className="text-[11px] mt-1" style={MONO}>
          いま <b style={{ color: p.nowPos < 25 ? "#4ade80" : p.nowPos > 100 ? "#facc15" : p.nowPos > 75 ? "#f87171" : undefined }}>
            {Math.round(p.nowPos)}%
          </b>
          <span className="text-[9px] text-[var(--color-text-secondary)] ml-1">
            {p.nowPos > 100 ? "箱の上" : p.nowPos < 0 ? "箱の下" : p.nowPos < 25 ? "下端付近" : p.nowPos > 75 ? "上端付近" : "中ほど"}
          </span>
        </div>
      </div>
    </div>
  );
}

export default function RangeLoopsPage() {
  const [d, setD] = useState<Data | null>(null);
  const [tab, setTab] = useState<"inLoop" | "broke">("inLoop");

  useEffect(() => {
    fetch("/api/screener/range-loops").then((r) => r.json()).then(setD).catch((e) => console.error("[range-loops]", e));
  }, []);

  const list = (tab === "inLoop" ? d?.inLoop : d?.broke) ?? [];

  return (
    <div className="max-w-5xl mx-auto px-4 py-6">
      <h1 className="text-[18px] font-bold mb-1">📦 箱往復スクリーナー</h1>
      <p className="text-[12px] text-[var(--color-text-secondary)] mb-3">
        同じ値幅を繰り返し行き来していて、いまもその箱の中にいる銘柄。
        {d?.asOf && <span className="ml-2" style={MONO}>基準日 {d.asOf} / 窓 {d.lookbackDays}日</span>}
      </p>

      {/* 正直な但し書き — 検証で分かったことをそのまま置く */}
      <div className="rounded-lg px-3 py-2.5 mb-4 text-[11px] leading-relaxed"
        style={{ background: "rgba(250,204,21,0.06)", border: "1px solid rgba(250,204,21,0.20)" }}>
        <div className="font-semibold mb-1" style={{ color: "#facc15" }}>これは売買シグナルではありません</div>
        <div className="text-[var(--color-text-secondary)]">
          過去3年ぶんの検証 (独立した基準日11回) で分かったこと:
          <br />・<b>箱の継続性は本物</b> — 関門を通った銘柄は、その後60営業日を箱の中で過ごす割合が
          統制群より <b>+10.9ポイント</b> 高い (t=5.22)。「同じ動きを繰り返す」性質は実在し、持続します。
          <br />・<b>ただし下端で買う優位は測れませんでした</b> — 箱の下端で買っても
          同条件の全銘柄と比べて <b>-1.67%</b> (t=-1.31)。統計的にはゼロと区別がつきません。
          <br />・洗練版 (反発確認・上端到達か箱割れかのレース・配当込み、2,410トレード) でも
          統制群との差は <b>+0.69% (t=0.76)</b> で不採用。
          勝率は高い (50.0% vs 41.4%) が、勝ったときの利幅が小さい (+13.4% vs +22.4%) ため相殺されます。
          <b>箱の予測しやすさと、取れる幅の狭さは同じことの裏表</b>でした。
          <br />つまりこの表は「値動きの地図」です。どこで何をするかは、あなたが決めてください。
        </div>
      </div>

      {d?.empty && <div className="text-[12px] text-[var(--color-text-secondary)]">{d.note}</div>}

      {d?.counts && (
        <div className="text-[11px] text-[var(--color-text-secondary)] mb-2" style={MONO}>
          {d.counts.evaluated}銘柄を評価 → 関門通過 {d.counts.passed}銘柄
        </div>
      )}

      <div className="flex gap-2 mb-2">
        {([["inLoop", `いまも箱の中 (${d?.counts?.inLoop ?? 0})`], ["broke", `箱を抜けた (${d?.counts?.broke ?? 0})`]] as const).map(([k, label]) => (
          <button key={k} onClick={() => setTab(k)}
            className="text-[11px] px-3 py-1 rounded"
            style={{
              background: tab === k ? "rgba(0,240,255,0.12)" : "rgba(255,255,255,0.04)",
              color: tab === k ? "var(--color-accent, #00f0ff)" : "var(--color-text-secondary)",
            }}>
            {label}
          </button>
        ))}
      </div>

      <div className="rounded-lg px-3" style={{ background: "var(--bg-card)", border: "1px solid rgba(0,240,255,0.10)" }}>
        {list.length === 0 && !d?.empty && <div className="py-4 text-[12px] text-[var(--color-text-secondary)]">該当なし</div>}
        {list.map((p) => <Row key={p.ticker} p={p} />)}
      </div>
    </div>
  );
}
