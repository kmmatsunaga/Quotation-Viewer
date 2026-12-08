"use client";

/**
 * 🗺 作戦カード (保有行の下の 1 行)。タップで開いて、その場で書く。
 * 別ページにしない理由: シナリオ / 買い方の設計 / if-then は別ページに置いて登録 0 件だった (2026-12-08 実測)。
 * ロジックは src/lib/play-card.ts、見張りは /api/cron/play-watch。
 */

import { useState } from "react";
import HelpTip from "@/components/HelpTip";
import { savePlayCard, deletePlayCard } from "@/lib/firestore";
import { draftCard, positionOf, jstToday, SWING_DEFAULT, SL_NEAR_PCT, type PlayCard, type PlayCardMode, type CardQuote } from "@/lib/play-card";

const MONO = { fontFamily: "'JetBrains Mono', monospace" };
const WARN = "#facc15";
const ALERT = "#ff5c7a";
const OK = "#4ade80";

interface Props {
  uid: string;
  ticker: string;
  name: string;
  market: string;
  avgCost: number;
  /** 資産ページが持っている現在値 (quote が無い時の代用) */
  price: number | null;
  /** 層から決める初期の種類: ⚔勝負 → スイング / それ以外 → 長期 */
  defaultMode: PlayCardMode;
  nextEarnings?: string | null;
  card: PlayCard | null;
  quote: CardQuote | null;
  showHelp?: boolean;
  onChange: (ticker: string, card: PlayCard | null) => void;
}

const yen = (v: number) => Math.round(v).toLocaleString("ja-JP");
const signed = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

export default function PlayCardStrip(p: Props) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<PlayCard | null>(null);
  const [saving, setSaving] = useState(false);
  const today = jstToday();
  const isJP = p.market === "JP";
  const q = p.quote ?? (p.price ? { price: p.price, dist25Pct: null } : null);

  const startEdit = () => {
    // 線の初期値は「今ここから」(現在値) で置く。買ってから時間が経った保有は、平均単価から引くと既に線の外にいる
    const fresh = draftCard({ ticker: p.ticker, name: p.name, market: p.market, mode: p.defaultMode, basePrice: q?.price ?? p.avgCost, today, nextEarnings: p.nextEarnings });
    setDraft(p.card ? { ...p.card } : { ...fresh, entryPrice: Math.round(p.avgCost * 100) / 100 });
    setOpen(true);
  };
  const save = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      await savePlayCard(p.uid, draft, !p.card);
      p.onChange(p.ticker, { ...draft, status: "active", notified: {} });
      setOpen(false);
    } finally { setSaving(false); }
  };
  const remove = async () => {
    if (!confirm(`${p.name} の作戦カードを削除しますか？`)) return;
    await deletePlayCard(p.uid, p.ticker);
    p.onChange(p.ticker, null);
    setOpen(false);
  };

  // ── 閉じている時: 1 行 ──
  if (!open) {
    if (!isJP) return null;   // 見張りの株価は日本株のみ対応
    if (!p.card) {
      return (
        <div className="px-4 pb-1.5">
          <button onClick={startEdit} className="text-[10px] px-2 py-0.5 hover:brightness-125" style={{ ...MONO, border: "1px dashed rgba(255,255,255,0.25)", color: "var(--color-text-secondary)", borderRadius: 2 }}>
            🗺 {p.defaultMode === "swing" ? "出口を決める" : "前提を書く"} ＋
          </button>
          {p.showHelp && <HelpTip id="playcard" size={14} />}
        </div>
      );
    }
    const c = p.card;
    const pos = positionOf(c, q, today);
    const chips: { text: string; color?: string }[] = [];
    if (c.takeProfit) {
      const hit = pos.toTakeProfitPct != null && pos.toTakeProfitPct <= 0;
      chips.push({ text: `利確 ${yen(c.takeProfit)}${pos.toTakeProfitPct != null ? (hit ? " 到達" : ` (あと ${signed(pos.toTakeProfitPct)})`) : ""}`, color: hit ? OK : undefined });
    }
    if (c.stopLoss) {
      const r = pos.toStopLossPct;
      chips.push({ text: `撤退 ${yen(c.stopLoss)}${r != null ? (r <= 0 ? " 割れ" : ` (あと −${r.toFixed(1)}%)`) : ""}`, color: r != null ? (r <= 0 ? ALERT : r <= SL_NEAR_PCT ? WARN : undefined) : undefined });
    } else if (c.mode === "long") chips.push({ text: "撤退 値段では動かさない" });
    if (c.deadline) {
      const d = pos.daysToDeadline!;
      chips.push({ text: `期限 ${md(c.deadline)} (${d > 0 ? `あと ${d} 営業日` : d === 0 ? "今日" : `${-d} 営業日超過`})`, color: d <= 0 ? ALERT : d <= 2 ? WARN : undefined });
    }
    if (c.reviewDate) {
      const d = pos.daysToReview!;
      chips.push({ text: `点検日 ${md(c.reviewDate)} (${d > 0 ? `あと ${d} 営業日` : d === 0 ? "今日" : "過ぎています"})`, color: d <= 0 ? ALERT : d <= 1 ? WARN : undefined });
    }
    if (pos.dist25Pct != null) chips.push({ text: `25日線 ${signed(pos.dist25Pct)}` });
    const words = c.mode === "long" ? c.thesis : c.reason;
    return (
      <div className="px-4 pb-1.5">
        <button onClick={startEdit} className="text-left text-[10px] leading-relaxed hover:brightness-125" style={{ ...MONO, color: "var(--color-text-secondary)" }} title="タップで編集">
          <span className="mr-1">🗺{c.mode === "swing" ? "⚔" : "🏔"}</span>
          {chips.map((ch, i) => (
            <span key={i} style={{ color: ch.color, fontWeight: ch.color ? 700 : 400 }}>{i > 0 && <span style={{ color: "var(--color-text-secondary)", fontWeight: 400 }}> ・ </span>}{ch.text}</span>
          ))}
          {words && <span className="opacity-70"> ・ 「{words.length > 28 ? `${words.slice(0, 28)}…` : words}」</span>}
        </button>
        {p.showHelp && <HelpTip id="playcard" size={14} />}
      </div>
    );
  }

  // ── 開いている時: その場で書く ──
  if (!draft) return null;
  const d = draft;
  const set = (patch: Partial<PlayCard>) => setDraft({ ...d, ...patch });
  const base = d.entryPrice ?? p.avgCost;
  const cur = q?.price ?? null;
  // 線までの距離は現在値から測る (これから動く幅)。平均単価比は上の行に出している
  const vsCur = (v: number | null) => (v && cur ? ` (現在値から ${signed(((v - cur) / cur) * 100)})` : "");
  const slBroken = cur != null && d.stopLoss != null && cur <= d.stopLoss;
  const tpPassed = cur != null && d.takeProfit != null && cur >= d.takeProfit;
  const num = (s: string) => (s === "" ? null : Number(s));
  const inputCls = "w-full px-2 py-1.5 text-[12px] bg-transparent outline-none";
  const inputStyle = { ...MONO, border: "1px solid var(--color-border)", color: "var(--color-text)" };
  const label = "text-[10px] text-[var(--color-text-secondary)] mb-0.5 block";
  const fillDefaults = () => {
    const f = draftCard({ ticker: p.ticker, name: p.name, market: p.market, mode: "swing", basePrice: cur ?? base, today });
    set({ takeProfit: f.takeProfit, stopLoss: f.stopLoss, deadline: f.deadline });
  };

  return (
    <div className="mx-4 mb-2 p-3 space-y-2" style={{ border: "1px solid rgba(0,240,255,0.35)", background: "rgba(0,240,255,0.03)", borderRadius: 4 }}>
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[12px] font-bold">🗺 作戦カード — {p.name}</span><HelpTip id="playcard" size={14} />
        <span className="flex gap-1 ml-auto">
          {(["swing", "long"] as PlayCardMode[]).map((m) => (
            <button key={m} onClick={() => set({ mode: m })} className="text-[10px] px-2 py-1" style={{ ...MONO, border: `1px solid ${d.mode === m ? "var(--color-accent)" : "var(--color-border)"}`, color: d.mode === m ? "var(--color-accent)" : "var(--color-text-secondary)" }}>
              {m === "swing" ? "⚔ スイング" : "🏔 長期"}
            </button>
          ))}
        </span>
      </div>
      <div className="text-[10px] text-[var(--color-text-secondary)]" style={MONO}>
        基準 {yen(base)}円 (平均単価){cur != null && <> ／ 現在 {yen(cur)}円 ({signed(((cur - base) / base) * 100)})</>}{q?.dist25Pct != null && <> ／ 25日線から {signed(q.dist25Pct)}</>}
      </div>

      <div>
        <label className={label}>入った理由 (通知でこの言葉をそのまま返します)</label>
        <input className={inputCls} style={inputStyle} value={d.reason} onChange={(e) => set({ reason: e.target.value })} placeholder="例: 決算で通期を上方修正、25日線まで押したので" />
      </div>

      {d.mode === "long" && (
        <div className="grid md:grid-cols-2 gap-2">
          <div>
            <label className={label}>前提 (なぜ持ち続けるのか)</label>
            <input className={inputCls} style={inputStyle} value={d.thesis} onChange={(e) => set({ thesis: e.target.value })} placeholder="例: AI 向け部品の受注が伸び続ける" />
          </div>
          <div>
            <label className={label}>前提が崩れる条件 (起きたら持つ理由がなくなる)</label>
            <input className={inputCls} style={inputStyle} value={d.breakIf} onChange={(e) => set({ breakIf: e.target.value })} placeholder="例: 受注が 2 四半期続けて前年割れ" />
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        <div>
          <label className={label}>利確の線 (円){vsCur(d.takeProfit)}</label>
          <input type="number" className={inputCls} style={inputStyle} value={d.takeProfit ?? ""} onChange={(e) => set({ takeProfit: num(e.target.value) })} placeholder="決めない" />
        </div>
        <div>
          <label className={label}>撤退の線 (円){vsCur(d.stopLoss)}</label>
          <input type="number" className={inputCls} style={inputStyle} value={d.stopLoss ?? ""} onChange={(e) => set({ stopLoss: num(e.target.value) })} placeholder={d.mode === "long" ? "値段では動かさない" : "決めない"} />
        </div>
        {d.mode === "swing" ? (
          <div>
            <label className={label}>期限 (この日までに決着)</label>
            <input type="date" className={inputCls} style={inputStyle} value={d.deadline ?? ""} onChange={(e) => set({ deadline: e.target.value || null })} />
          </div>
        ) : (
          <div>
            <label className={label}>点検日 (次の決算など)</label>
            <input type="date" className={inputCls} style={inputStyle} value={d.reviewDate ?? ""} onChange={(e) => set({ reviewDate: e.target.value || null })} />
          </div>
        )}
        {d.mode === "swing" && (
          <div className="flex items-end">
            <button onClick={fillDefaults} className="w-full text-[10px] px-2 py-1.5" style={{ ...MONO, border: "1px solid var(--color-border)", color: "var(--color-text-secondary)" }} title="過去の中期おすすめで最も安定していた組み合わせ (有意ではない)">
              現在値から初期値 (+{SWING_DEFAULT.tpPct}% / −{SWING_DEFAULT.slPct}% / {SWING_DEFAULT.days}営業日)
            </button>
          </div>
        )}
      </div>

      {slBroken && <div className="text-[11px]" style={{ color: ALERT }}>現在値はすでに撤退の線の下です。保存すると次の見張りで知らせが届きます。</div>}
      {tpPassed && <div className="text-[11px]" style={{ color: OK }}>現在値はすでに利確の線の上です。</div>}

      <div className="flex gap-2 items-center flex-wrap">
        <button onClick={save} disabled={saving} className="text-[11px] px-4 py-1.5 font-bold disabled:opacity-50" style={{ ...MONO, border: "1px solid var(--color-accent)", color: "var(--color-accent)" }}>{saving ? "保存中..." : "保存して見張らせる"}</button>
        <button onClick={() => setOpen(false)} className="text-[11px] px-3 py-1.5" style={{ ...MONO, border: "1px solid var(--color-border)", color: "var(--color-text-secondary)" }}>閉じる</button>
        {p.card && <button onClick={remove} className="text-[11px] px-3 py-1.5 ml-auto" style={{ ...MONO, color: "var(--color-text-secondary)" }}>削除</button>}
        <span className="text-[10px] text-[var(--color-text-secondary)] w-full">数字はあなたが決めます。Cavka は線に触れた時だけ LINE で知らせ、注文は出しません。</span>
      </div>
    </div>
  );
}
