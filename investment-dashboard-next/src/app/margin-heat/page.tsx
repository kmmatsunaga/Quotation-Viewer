"use client";

/**
 * 🔥 需給の温度計 — いま誰がどちらに溜まっているか
 *
 * 日証金の貸借残高 (個人の建玉が見える唯一の全銘柄・日次データ) を並べる。
 *
 * ⚠ 位置づけ: これは【記述】であって予測ではない。
 *   「買い残が多いから下がる」は未検定 (H10-H14、事前宣言済み・データ蓄積中)。
 *   箱往復で「継続性は本物だが儲からない」を経験した直後なので、
 *   検定を通っていないものを売買シグナルの顔で出さない。
 */

import { useEffect, useState } from "react";

const MONO = { fontFamily: "'JetBrains Mono', monospace" };

interface Row {
  ticker: string; name: string; market: string;
  loanBalance: number; lendBalance: number | null; ratio: number | null;
  premiumRate: number | null; restriction: string | null;
  loanChangePct: number | null; close: number | null; ret5dPct: number | null;
  loanYen: number | null;
}
interface Data {
  ok: boolean; empty?: boolean; note?: string; date?: string; universe?: number;
  crowded?: Row[]; squeeze?: Row[]; surging?: Row[];
}

const oku = (v: number | null | undefined) => (v == null ? "—" : `${(v / 1e8).toFixed(0)}億`);
const pct = (v: number | null | undefined) =>
  v == null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;

const TABS = [
  { key: "crowded", label: "🔥 買いが溜まっている", desc: "融資残高 (個人の買い建て) が大きい順。反対売買がいずれ出る「予約された売り」でもある" },
  { key: "surging", label: "📈 直近で急増", desc: "この5営業日で融資残高が増えた順。群衆が今まさに入ってきている銘柄" },
  { key: "squeeze", label: "⚡ 売り長 (踏み上げの形)", desc: "貸借倍率が1未満 = 売り方のほうが多い。買い戻しで急騰しうる形" },
] as const;

export default function MarginHeatPage() {
  const [d, setD] = useState<Data | null>(null);
  const [tab, setTab] = useState<(typeof TABS)[number]["key"]>("crowded");

  useEffect(() => {
    fetch("/api/screener/margin-heat?limit=25")
      .then((r) => r.json()).then(setD)
      .catch((e) => console.error("[margin-heat]", e));
  }, []);

  const list = (d?.[tab] as Row[] | undefined) ?? [];
  const meta = TABS.find((t) => t.key === tab)!;

  return (
    <div className="max-w-5xl mx-auto px-4 py-6">
      <h1 className="text-[18px] font-bold mb-1">🔥 需給の温度計</h1>
      <p className="text-[12px] text-[var(--color-text-secondary)] mb-3">
        日証金の貸借残高から「いま誰がどちらに溜まっているか」を見る。
        {d?.date && <span className="ml-2" style={MONO}>{d.date} 時点 / {d.universe}銘柄</span>}
      </p>

      <div className="rounded-lg px-3 py-2.5 mb-4 text-[11px] leading-relaxed"
        style={{ background: "rgba(250,204,21,0.06)", border: "1px solid rgba(250,204,21,0.20)" }}>
        <div className="font-semibold mb-1" style={{ color: "#facc15" }}>これは記述であって、予測ではありません</div>
        <div className="text-[var(--color-text-secondary)]">
          「買い残が多いから下がる」「売り長だから踏み上げる」は、実務でよく言われますが
          <b>まだ検定していません</b> (仮説 H10-H14 として事前宣言済み、データ蓄積中)。
          いま出せるのは「そうなっている」という事実だけです。
          <br />なお、これは信用残の全体ではなく<b>制度信用のうち日証金を通る分</b>で、個人の建玉の一部です。
        </div>
      </div>

      <div className="flex gap-2 mb-2 flex-wrap">
        {TABS.map((t) => (
          <button key={t.key} onClick={() => setTab(t.key)}
            className="text-[11px] px-3 py-1 rounded"
            style={{
              background: tab === t.key ? "rgba(0,240,255,0.12)" : "rgba(255,255,255,0.04)",
              color: tab === t.key ? "var(--color-accent, #00f0ff)" : "var(--color-text-secondary)",
            }}>
            {t.label}
          </button>
        ))}
      </div>
      <div className="text-[10px] text-[var(--color-text-secondary)] mb-2 pl-1">{meta.desc}</div>

      {d?.empty && <div className="text-[12px] text-[var(--color-text-secondary)]">{d.note}</div>}

      <div className="rounded-lg px-3" style={{ background: "var(--bg-card)", border: "1px solid rgba(0,240,255,0.10)" }}>
        {list.length === 0 && !d?.empty && <div className="py-4 text-[12px] text-[var(--color-text-secondary)]">読み込み中…</div>}
        {list.map((r, i) => (
          <div key={r.ticker} className="py-2 border-b border-white/5 flex items-center gap-3">
            <span className="text-[10px] text-[var(--color-text-secondary)] w-5 shrink-0" style={MONO}>{i + 1}</span>
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-2 flex-wrap">
                <span className="font-semibold text-[13px] truncate">{r.name}</span>
                <span className="text-[10px] text-[var(--color-text-secondary)]" style={MONO}>{r.ticker}</span>
                {r.restriction && <span className="text-[9px] px-1 rounded" style={{ background: "rgba(248,113,113,0.15)", color: "#f87171" }}>{r.restriction}</span>}
                {r.premiumRate != null && r.premiumRate > 0 && (
                  <span className="text-[9px] px-1 rounded" style={{ background: "rgba(250,204,21,0.15)", color: "#facc15" }}>逆日歩{r.premiumRate}</span>
                )}
              </div>
              <div className="text-[10px] text-[var(--color-text-secondary)] mt-0.5" style={MONO}>
                融資 {r.loanBalance.toLocaleString()}株 ({oku(r.loanYen)}円)
                ・貸株 {(r.lendBalance ?? 0).toLocaleString()}株
                ・倍率 {r.ratio == null ? "売り無し" : r.ratio}
                {r.ret5dPct != null && <span className="ml-2">株価5日 {pct(r.ret5dPct)}</span>}
              </div>
            </div>
            <div className="text-right shrink-0" style={{ width: 92 }}>
              {tab === "surging" ? (
                <>
                  <div className="text-[14px] font-bold" style={{ color: "#f87171" }}>{pct(r.loanChangePct)}</div>
                  <div className="text-[9px] text-[var(--color-text-secondary)]">買い残5日</div>
                </>
              ) : tab === "squeeze" ? (
                <>
                  <div className="text-[14px] font-bold" style={{ color: "#4ade80" }}>{r.ratio}</div>
                  <div className="text-[9px] text-[var(--color-text-secondary)]">貸借倍率</div>
                </>
              ) : (
                <>
                  <div className="text-[14px] font-bold">{oku(r.loanYen)}</div>
                  <div className="text-[9px] text-[var(--color-text-secondary)]">買い建て金額</div>
                </>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="text-[9px] text-[var(--color-text-secondary)] opacity-70 mt-3 leading-relaxed">
        出所: 日本証券金融 貸借取引残高。個人の分析用途に限り利用しています。
      </div>
    </div>
  );
}
