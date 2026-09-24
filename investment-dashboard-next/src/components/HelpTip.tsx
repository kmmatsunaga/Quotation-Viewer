"use client";

/**
 * ❓ HelpTip — 画面のどこにでも置ける「?」ボタン。押すと解説ウィンドウが開く。
 *
 * 使い方: <HelpTip id="layers" />  (解説文は src/lib/help-texts.ts の HELP に書く)
 * 見た目は小さな丸い「?」だけ。開くまで画面を汚さない (2026-09-24 ユーザー要望)。
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import { HELP } from "@/lib/help-texts";

const MONO = { fontFamily: "'JetBrains Mono', monospace" };

export default function HelpTip({ id, size = 16 }: { id: string; size?: number }) {
  const [open, setOpen] = useState(false);
  const h = HELP[id];

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!h) return null;

  return (
    <>
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); setOpen(true); }}
        aria-label={`${h.title} の説明`}
        title="使い方を見る"
        className="inline-flex items-center justify-center align-middle ml-1.5 shrink-0 hover:brightness-125 transition-all"
        style={{
          width: size, height: size, borderRadius: "50%", fontSize: Math.max(9, size - 6), fontWeight: 700, ...MONO,
          color: "var(--color-accent, #00f0ff)", border: "1px solid rgba(0,240,255,0.45)", background: "rgba(0,240,255,0.08)",
        }}
      >
        ?
      </button>

      {open && (
        <div
          className="fixed inset-0 z-[1000] flex items-end sm:items-center justify-center p-3"
          style={{ background: "rgba(0,0,0,0.55)" }}
          onClick={() => setOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-[560px] max-h-[85vh] overflow-y-auto rounded-lg p-5 space-y-3"
            style={{ background: "var(--bg-card, #0b1020)", border: "1px solid rgba(0,240,255,0.35)", boxShadow: "0 0 30px rgba(0,240,255,0.15)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="flex-1">
                <div className="text-[16px] font-bold leading-snug">{h.title}</div>
                <div className="text-[13px] mt-1 leading-relaxed" style={{ color: "var(--color-accent, #00f0ff)" }}>{h.lead}</div>
              </div>
              <button onClick={() => setOpen(false)} aria-label="閉じる"
                className="text-[var(--color-text-secondary)] hover:text-[var(--color-text)] text-lg leading-none px-1">×</button>
            </div>

            <div>
              <div className="text-[10px] uppercase tracking-[0.15em] text-[var(--color-text-secondary)] mb-1" style={MONO}>読み方</div>
              <ul className="space-y-1.5">
                {h.body.map((p, i) => (
                  <li key={i} className="text-[13px] leading-relaxed pl-3 relative">
                    <span className="absolute left-0 text-[var(--color-text-secondary)]">·</span>{p}
                  </li>
                ))}
              </ul>
            </div>

            {h.dont && h.dont.length > 0 && (
              <div className="rounded p-3" style={{ background: "rgba(255,176,0,0.06)", border: "1px solid rgba(255,176,0,0.3)" }}>
                <div className="text-[10px] uppercase tracking-[0.15em] mb-1" style={{ ...MONO, color: "#ffb000" }}>やりがちな誤読</div>
                <ul className="space-y-1">
                  {h.dont.map((p, i) => <li key={i} className="text-[13px] leading-relaxed">・{p}</li>)}
                </ul>
              </div>
            )}

            {h.links && h.links.length > 0 && (
              <div className="flex gap-1.5 flex-wrap">
                {h.links.map((l) => (
                  <Link key={l.href} href={l.href} onClick={() => setOpen(false)}
                    className="text-[11px] px-2 py-1 rounded"
                    style={{ border: "1px solid rgba(255,255,255,0.15)", color: "var(--color-text-secondary)" }}>
                    → {l.label}
                  </Link>
                ))}
              </div>
            )}

            <div className="text-[10px] text-[var(--color-text-secondary)] opacity-70" style={MONO}>Esc / 外側タップで閉じる</div>
          </div>
        </div>
      )}
    </>
  );
}
