"use client";

/**
 * 📅 イベント地平線 — 確定した未来だけを並べる
 *
 * 「先読み」の第一の形。予測はできないが、日程はもう決まっている。
 * 各イベントには過去の実測反応幅だけを添える (確率は出さない)。
 */

import { useEffect, useState } from "react";

const MONO = { fontFamily: "'JetBrains Mono', monospace" };

interface Reaction { name: string; samples: number; meanAbsMovePct: number; maxUpPct: number; maxDownPct: number; upRate: number; note: string }
interface Playbook { checkBefore: string[]; ifHot: string; ifCool: string; unknowable: string[] }
interface MacroItem { date: string; releaseDate: string; name: string; daysAhead: number; reaction: Reaction | null; playbook: Playbook | null }
interface EarningsItem { ticker: string; name: string; date: string; daysAhead: number; held: boolean }
interface SplitItem { ticker: string; name: string; kind: "split" | "reverse"; label: string; exDate: string; lastCumDate: string | null; daysAhead: number; held: boolean; watched: boolean; pdf: string }
interface Horizon { generatedAt: string; windowDays: number; macro: MacroItem[]; earnings: EarningsItem[]; splits?: SplitItem[]; note: string }

export default function EventHorizon({ tickers = [], heldTickers = [] }: { tickers?: string[]; heldTickers?: string[] }) {
  const [h, setH] = useState<Horizon | null>(null);
  const [open, setOpen] = useState(false);
  const [pbOpen, setPbOpen] = useState<number | null>(null); // 読み方を開いているマクロ行 index

  const key = tickers.join(",");
  useEffect(() => {
    const qs = new URLSearchParams({ days: "21" });
    if (tickers.length) qs.set("tickers", tickers.join(","));
    if (heldTickers.length) qs.set("held", heldTickers.join(","));
    fetch(`/api/events/horizon?${qs}`)
      .then((r) => r.json())
      .then((j) => { if (j?.ok) setH(j.horizon as Horizon); })
      .catch((e) => console.error("[event-horizon]", e));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const splits = h?.splits ?? [];
  if (!h || (h.macro.length === 0 && h.earnings.length === 0 && splits.length === 0)) return null;

  const next = h.macro[0];
  const soonEarnings = h.earnings.filter((e) => e.daysAhead <= 7);
  const watchedSplits = splits.filter((s) => s.watched);

  return (
    <div
      className="rounded-lg cursor-pointer select-none"
      style={{ background: "var(--bg-card)", border: "1px solid rgba(0,240,255,0.10)" }}
      onClick={() => setOpen((v) => !v)}
    >
      <div className="flex items-center gap-3 px-4 py-2.5 flex-wrap">
        <span className="text-[10px] uppercase tracking-[0.15em] text-[var(--color-text-secondary)] shrink-0" style={MONO}>
          📅 確定した未来
        </span>
        {next && (
          <span className="text-[12px]">
            次は <b>{next.name}</b>
            <span className="ml-1.5 text-[var(--color-text-secondary)]" style={MONO}>
              あと{next.daysAhead}日 ({next.date})
            </span>
            {next.reaction && (
              <span className="ml-2 text-[11px]" style={{ color: next.reaction.meanAbsMovePct >= 1.5 ? "#facc15" : "var(--color-text-secondary)" }}>
                過去平均 ±{next.reaction.meanAbsMovePct}%
              </span>
            )}
          </span>
        )}
        {soonEarnings.length > 0 && (
          <span className="text-[11px]" style={{ color: "#facc15" }}>
            🗓 7日以内の決算 {soonEarnings.length}件
          </span>
        )}
        {watchedSplits.length > 0 && (
          <span className="text-[11px]" style={{ color: "#fbbf24" }} title="保有・お気に入りの銘柄に分割/併合の落ち日が来ます。その日の株価は新しい株数ベースになります">
            🪓 保有/監視の分割 {watchedSplits.length}件 (次 {watchedSplits[0].exDate})
          </span>
        )}
        <span className="text-[9px] text-[var(--color-text-secondary)] ml-auto">{open ? "▼" : "▶"}</span>
      </div>

      {open && (
        <div className="px-4 pb-3 space-y-2 border-t border-white/5 pt-2">
          {h.macro.length > 0 && (
            <div>
              <div className="text-[10px] text-[var(--color-text-secondary)] mb-1" style={MONO}>マクロ日程 (今後{h.windowDays}日)</div>
              {h.macro.map((m, i) => (
                <div key={i} className="text-[11px] leading-relaxed mb-1">
                  <span className="tabular-nums text-[var(--color-text-secondary)]" style={MONO}>{m.date}</span>
                  <span className="ml-2 font-semibold">{m.name}</span>
                  <span className="ml-1.5 text-[var(--color-text-secondary)]">あと{m.daysAhead}日</span>
                  {m.playbook && (
                    <button
                      className="ml-2 text-[10px] px-1.5 py-0.5 rounded"
                      style={{ background: "rgba(0,240,255,0.08)", color: "var(--color-accent, #00f0ff)" }}
                      onClick={(e) => { e.stopPropagation(); setPbOpen(pbOpen === i ? null : i); }}
                    >
                      📖 読み方 {pbOpen === i ? "▼" : "▶"}
                    </button>
                  )}
                  {m.reaction && (
                    <div className="text-[10px] text-[var(--color-text-secondary)] pl-1">{m.reaction.note}</div>
                  )}
                  {m.playbook && pbOpen === i && (
                    <div
                      className="mt-1.5 mb-2 ml-1 pl-2.5 py-1.5 pr-2 space-y-1.5 rounded"
                      style={{ borderLeft: "2px solid rgba(0,240,255,0.25)", background: "rgba(255,255,255,0.02)" }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div>
                        <div className="text-[10px] font-semibold mb-0.5" style={{ color: "var(--color-accent, #00f0ff)" }}>✅ 発表前に確認するもの</div>
                        {m.playbook.checkBefore.map((c, j) => (
                          <div key={j} className="text-[10px] text-[var(--color-text-secondary)] leading-relaxed">・{c}</div>
                        ))}
                      </div>
                      <div>
                        <div className="text-[10px] font-semibold mb-0.5" style={{ color: "#f87171" }}>🔥 上振れ (予想より強い) なら</div>
                        <div className="text-[10px] text-[var(--color-text-secondary)] leading-relaxed">{m.playbook.ifHot}</div>
                      </div>
                      <div>
                        <div className="text-[10px] font-semibold mb-0.5" style={{ color: "#60a5fa" }}>❄ 下振れ (予想より弱い) なら</div>
                        <div className="text-[10px] text-[var(--color-text-secondary)] leading-relaxed">{m.playbook.ifCool}</div>
                      </div>
                      <div>
                        <div className="text-[10px] font-semibold mb-0.5" style={{ color: "#facc15" }}>🚫 予想できないもの (ここは読めない)</div>
                        {m.playbook.unknowable.map((c, j) => (
                          <div key={j} className="text-[10px] text-[var(--color-text-secondary)] leading-relaxed">・{c}</div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {h.earnings.length > 0 && (
            <div>
              <div className="text-[10px] text-[var(--color-text-secondary)] mb-1" style={MONO}>決算予定</div>
              {h.earnings.map((e) => (
                <div key={e.ticker} className="text-[11px]">
                  <span className="tabular-nums text-[var(--color-text-secondary)]" style={MONO}>{e.date}</span>
                  <span className="ml-2">{e.name}</span>
                  <span className="ml-1 text-[10px] text-[var(--color-text-secondary)]">{e.ticker}</span>
                  <span className="ml-1.5 text-[var(--color-text-secondary)]">あと{e.daysAhead}日</span>
                  {e.held && <span className="ml-1.5" style={{ color: "#facc15" }}>保有中</span>}
                </div>
              ))}
            </div>
          )}

          {splits.length > 0 && (
            <div>
              <div className="text-[10px] text-[var(--color-text-secondary)] mb-1" style={MONO}>🪓 分割・併合の落ち日 (今後{h.windowDays}日・市場全体)</div>
              {splits.map((s) => (
                <div key={`${s.ticker}-${s.exDate}`} className="text-[11px]" style={{ opacity: s.watched ? 1 : 0.6 }}>
                  <span className="tabular-nums text-[var(--color-text-secondary)]" style={MONO}>{s.exDate}</span>
                  <span className="ml-2">{s.name}</span>
                  <span className="ml-1 text-[10px] text-[var(--color-text-secondary)]">{s.ticker}</span>
                  <span className="ml-1.5 font-semibold" style={{ color: s.kind === "reverse" ? "#60a5fa" : "#fbbf24" }}>{s.kind === "reverse" ? "併合" : "分割"} {s.label}</span>
                  <span className="ml-1.5 text-[var(--color-text-secondary)]">あと{s.daysAhead}日{s.lastCumDate ? ` (権利付最終 ${s.lastCumDate.slice(5)})` : ""}</span>
                  {s.held && <span className="ml-1.5" style={{ color: "#facc15" }}>保有中</span>}
                  {!s.held && s.watched && <span className="ml-1.5 text-[10px]" style={{ color: "#fbbf24" }}>監視中</span>}
                  <a href={s.pdf} target="_blank" rel="noreferrer" className="ml-1.5 text-[10px] underline opacity-70" onClick={(e) => e.stopPropagation()}>開示</a>
                </div>
              ))}
            </div>
          )}

          <div className="text-[9px] text-[var(--color-text-secondary)] opacity-70 leading-relaxed">{h.note}</div>
        </div>
      )}
    </div>
  );
}
