"use client";

/**
 * 🩺 データ管理 — 何が止まっていて、何を待っているか
 *
 * ユーザーの要望 (2026-08-14):
 *   「更新データがたくさんある。検証予定も渋滞しがち。エラーで止まることもある。
 *     エラーがあれば分かりやすく知らせてほしい。そしたら相談できるように」
 *
 * 方針:
 *   ・止まっているものを最上段に、大きく出す。正常なものは畳んでおく。
 *   ・「何が作っているか」「止まると何が困るか」を必ず添える。
 *     相談するとき、この2つが分かっていれば話が早い。
 *   ・検証待ちは残り日数ではなく【観測が何%貯まったか】で見せる。
 */

import HelpTip from "@/components/HelpTip";
import { useEffect, useState } from "react";

const MONO = { fontFamily: "'JetBrains Mono', monospace" };

type Status = "ok" | "warn" | "error" | "unknown";
interface Check {
  key: string; label: string; producer: string; impact: string;
  cadence: string; ref: string; kind: string;
  lastDate: string | null; status: Status; lagDays: number | null; detail: string;
}
interface QueueRow {
  id: string; label: string; horizon: number; expect: string; status: string;
  registeredAt: string; evaluateAfter: string;
  inSampleEffect: number | null; inSampleT: number | null;
  usableDays: number; minDays: number; progressPct: number; daysUntil: number;
}
interface ResultRow {
  id: string; evaluatedAt: string; verdict: string;
  effect: number | null; tNW: number | null; days: number; note: string;
}
interface Data {
  ok: boolean; error?: string; today?: string;
  counts?: Record<Status, number>; checks?: Check[];
  queue?: QueueRow[]; recent?: ResultRow[]; worst?: Status;
}

const STYLE: Record<Status, { color: string; bg: string; icon: string; word: string }> = {
  error:   { color: "#f87171", bg: "rgba(248,113,113,0.10)", icon: "🔴", word: "停止" },
  unknown: { color: "#f87171", bg: "rgba(248,113,113,0.08)", icon: "❓", word: "不明" },
  warn:    { color: "#facc15", bg: "rgba(250,204,21,0.10)",  icon: "🟡", word: "遅延" },
  ok:      { color: "#4ade80", bg: "rgba(74,222,128,0.06)",  icon: "🟢", word: "正常" },
};

const CADENCE: Record<string, string> = {
  weekday: "平日毎日", daily: "毎日", weekly: "週次", manual: "手動",
};

function CheckCard({ c, compact }: { c: Check; compact?: boolean }) {
  const s = STYLE[c.status];
  return (
    <div className="rounded-lg px-3 py-2 mb-1.5" style={{ background: s.bg, border: `1px solid ${s.color}33` }}>
      <div className="flex items-center gap-2 flex-wrap">
        <span>{s.icon}</span>
        <span className="font-semibold text-[13px]">{c.label}</span>
        <span className="text-[10px] px-1.5 rounded" style={{ background: "rgba(255,255,255,0.06)" }}>{CADENCE[c.cadence] ?? c.cadence}</span>
        <span className="text-[11px] ml-auto" style={{ color: s.color, ...MONO }}>{s.word}</span>
      </div>
      <div className="text-[11px] text-[var(--color-text-secondary)] mt-1" style={MONO}>{c.detail}</div>
      {!compact && (
        <div className="text-[10px] text-[var(--color-text-secondary)] opacity-80 mt-1 leading-relaxed">
          作っているもの: {c.producer}
          <br />止まると: {c.impact}
        </div>
      )}
    </div>
  );
}

export default function OpsPage() {
  const [d, setD] = useState<Data | null>(null);
  const [showOk, setShowOk] = useState(false);

  useEffect(() => {
    fetch("/api/ops/health").then((r) => r.json()).then(setD)
      .catch((e) => setD({ ok: false, error: String(e) }));
  }, []);

  if (!d) return <div className="max-w-4xl mx-auto px-4 py-6 text-[12px] text-[var(--color-text-secondary)]">診断中…</div>;
  if (!d.ok) return (
    <div className="max-w-4xl mx-auto px-4 py-6">
      <h1 className="text-[18px] font-bold mb-2">🩺 データ管理<HelpTip id="ops" /></h1>
      <div className="rounded-lg px-3 py-3 text-[12px]" style={{ background: "rgba(248,113,113,0.10)", border: "1px solid rgba(248,113,113,0.3)" }}>
        <div className="font-semibold mb-1" style={{ color: "#f87171" }}>診断自体が失敗しました</div>
        <div className="text-[var(--color-text-secondary)]" style={MONO}>{d.error}</div>
      </div>
    </div>
  );

  const checks = d.checks ?? [];
  const bad = checks.filter((c) => c.status === "error" || c.status === "unknown");
  const warn = checks.filter((c) => c.status === "warn");
  const ok = checks.filter((c) => c.status === "ok");
  const queue = d.queue ?? [];
  const pending = queue.filter((q) => q.status === "pending");
  const decided = queue.filter((q) => q.status !== "pending");

  return (
    <div className="max-w-4xl mx-auto px-4 py-6">
      <h1 className="text-[18px] font-bold mb-1">🩺 データ管理<HelpTip id="ops" /></h1>
      <p className="text-[12px] text-[var(--color-text-secondary)] mb-4">
        cronの報告ではなく<b>データが実際に届いたか</b>で判定しています。
        {d.today && <span className="ml-2" style={MONO}>{d.today} 時点</span>}
      </p>

      {/* 総括 */}
      <div className="rounded-lg px-4 py-3 mb-4" style={{
        background: bad.length ? STYLE.error.bg : warn.length ? STYLE.warn.bg : STYLE.ok.bg,
        border: `1px solid ${(bad.length ? STYLE.error : warn.length ? STYLE.warn : STYLE.ok).color}44`,
      }}>
        <div className="text-[14px] font-bold" style={{ color: (bad.length ? STYLE.error : warn.length ? STYLE.warn : STYLE.ok).color }}>
          {bad.length ? `🔴 ${bad.length}件が止まっています` : warn.length ? `🟡 ${warn.length}件が遅れています` : "🟢 すべて正常に動いています"}
        </div>
        <div className="text-[11px] text-[var(--color-text-secondary)] mt-1">
          正常 {ok.length} / 遅延 {warn.length} / 停止・不明 {bad.length}
          {(bad.length > 0 || warn.length > 0) && "　— 下の内容をそのまま相談してもらえれば調べます"}
        </div>
      </div>

      {/* 要対応 */}
      {bad.length > 0 && (
        <section className="mb-4">
          <h2 className="text-[12px] font-semibold mb-1.5" style={{ color: STYLE.error.color }}>要対応</h2>
          {bad.map((c) => <CheckCard key={c.key} c={c} />)}
        </section>
      )}
      {warn.length > 0 && (
        <section className="mb-4">
          <h2 className="text-[12px] font-semibold mb-1.5" style={{ color: STYLE.warn.color }}>遅延</h2>
          {warn.map((c) => <CheckCard key={c.key} c={c} />)}
        </section>
      )}

      {/* 正常 (畳んでおく) */}
      <section className="mb-5">
        <button onClick={() => setShowOk((v) => !v)}
          className="text-[12px] font-semibold mb-1.5" style={{ color: STYLE.ok.color }}>
          正常 {ok.length}件 {showOk ? "▼" : "▶"}
        </button>
        {showOk && ok.map((c) => <CheckCard key={c.key} c={c} compact />)}
      </section>

      {/* 検証待ちの行列 */}
      <section className="mb-5">
        <h2 className="text-[13px] font-semibold mb-1">📒 検証待ちの行列</h2>
        <p className="text-[10px] text-[var(--color-text-secondary)] mb-2">
          凍結した仮説を、登録日より後の新データだけで判定します。観測が{pending[0]?.minDays ?? 60}営業日たまるまで判定しません。
        </p>
        {pending.length === 0 && <div className="text-[11px] text-[var(--color-text-secondary)]">待機中の仮説はありません</div>}
        {pending.map((q) => (
          <div key={q.id} className="rounded-lg px-3 py-2 mb-1.5" style={{ background: "var(--bg-card)", border: "1px solid rgba(0,240,255,0.10)" }}>
            <div className="flex items-baseline gap-2 flex-wrap">
              <span className="text-[11px] font-bold" style={MONO}>{q.id}</span>
              <span className="text-[12px]">{q.label}</span>
              <span className="text-[10px] text-[var(--color-text-secondary)] ml-auto" style={MONO}>
                {q.evaluateAfter} 以降
              </span>
            </div>
            <div className="mt-1.5 h-1.5 rounded" style={{ background: "rgba(255,255,255,0.06)" }}>
              <div className="h-1.5 rounded" style={{
                width: `${q.progressPct}%`,
                background: q.progressPct >= 100 ? "#4ade80" : "var(--color-accent, #00f0ff)",
              }} />
            </div>
            <div className="text-[10px] text-[var(--color-text-secondary)] mt-1" style={MONO}>
              観測 {q.usableDays}/{q.minDays}営業日 ({q.progressPct}%)
              ・{q.horizon}日先 ・登録時 {q.inSampleEffect}% (t={q.inSampleT})
            </div>
          </div>
        ))}
        {decided.length > 0 && (
          <div className="text-[10px] text-[var(--color-text-secondary)] mt-2">
            判定済み: {decided.map((q) => `${q.id}(${q.status === "confirmed" ? "確認" : "棄却"})`).join(" / ")}
          </div>
        )}
      </section>

      {/* 直近の判定 */}
      {(d.recent ?? []).length > 0 && (
        <section className="mb-4">
          <h2 className="text-[13px] font-semibold mb-1.5">直近の判定結果</h2>
          {(d.recent ?? []).map((r, i) => (
            <div key={i} className="text-[11px] py-1 border-b border-white/5">
              <span style={MONO}>{r.evaluatedAt}</span>
              <span className="ml-2 font-semibold">{r.id}</span>
              <span className="ml-2" style={{ color: r.verdict === "confirmed" ? "#4ade80" : r.verdict === "rejected" ? "#f87171" : "var(--color-text-secondary)" }}>
                {r.verdict === "confirmed" ? "✅確認" : r.verdict === "rejected" ? "❌棄却" : "⏳保留"}
              </span>
              <div className="text-[10px] text-[var(--color-text-secondary)] pl-1">{r.note}</div>
            </div>
          ))}
        </section>
      )}

      <div className="text-[9px] text-[var(--color-text-secondary)] opacity-70 leading-relaxed">
        判定基準: 想定周期の許容遅れを超えたら遅延、その2倍を超えたら停止。
        休日や祝日のずれで一時的に遅延と出ることがあります。
      </div>
    </div>
  );
}
