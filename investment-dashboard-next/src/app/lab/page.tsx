"use client";

/**
 * 🧪 研究ボード — いま測っていること / 養生中 / 判定済み / 地図
 *
 * 2026-09-29 ユーザー要望「いま取り組んでいることをページで可視化」。
 * 思想: 宣言 → 測定 → 養生 → 採用 or 棄却 or 地図、の一本道を見せる。
 * 棄却も消さない (何が効かなかったかは資産)。
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import HelpTip from "@/components/HelpTip";

const MONO = { fontFamily: "'JetBrains Mono', monospace" };

interface Hypo {
  id: string; grp: string; title: string; subject: string | null; trigger: string | null; horizon: string | null;
  expect: string | null; status: "declared" | "measuring" | "incubating" | "adopted" | "rejected" | "map";
  declaredAt: string | null; measuredAt: string | null; n: number | null; effect: number | null; tStat: number | null;
  h1: number | null; h2: number | null; note: string | null; link: string | null;
}
interface QueueItem { id: string; label: string; horizon: number; expect: string; status: string; evaluateAfter: string; progressPct: number; usableDays: number; daysUntil: number; inSampleEffect?: number; inSampleT?: number }
interface Resp {
  ok: boolean; error?: string; generatedAt?: string;
  hypotheses?: Hypo[];
  factory?: { k: string; status: string; n: number }[];
  walkforward?: { queue: QueueItem[]; recent: Record<string, unknown>[] };
  opsWorst?: string | null;
}

const STATUS: Record<Hypo["status"], { label: string; color: string; emoji: string }> = {
  declared:   { label: "宣言済み・測定前", color: "#00f0ff", emoji: "📝" },
  measuring:  { label: "測定中",         color: "#38bdf8", emoji: "🔬" },
  incubating: { label: "養生中",         color: "#a78bfa", emoji: "🌱" },
  adopted:    { label: "採用",           color: "#4ade80", emoji: "✅" },
  map:        { label: "地図 (基礎確率)", color: "#facc15", emoji: "🗺" },
  rejected:   { label: "棄却",           color: "#8a9aba", emoji: "❌" },
};
const ORDER: Hypo["status"][] = ["declared", "measuring", "incubating", "adopted", "map", "rejected"];

const fmt = (v: number | null | undefined, d = 2, sign = true) => (v == null ? "—" : `${sign && v > 0 ? "+" : ""}${v.toFixed(d)}`);

export default function LabPage() {
  const [data, setData] = useState<Resp | null>(null);
  const [showRejected, setShowRejected] = useState(false);
  useEffect(() => {
    fetch("/api/lab/board").then((r) => r.json()).then(setData).catch(() => setData({ ok: false, error: "取得失敗" }));
  }, []);

  if (!data) return <div className="text-center py-16 text-[12px] text-[var(--color-text-secondary)]">🧪 台帳を読んでいます…</div>;
  if (!data.ok) return <div className="text-center py-16 text-sm text-red-400" style={MONO}>⚠ {data.error}</div>;

  const hs = data.hypotheses ?? [];
  const by = (s: Hypo["status"]) => hs.filter((h) => h.status === s);
  const factory = data.factory ?? [];
  const fac = (k: string, st: string) => factory.find((f) => f.k === k && f.status === st)?.n ?? 0;
  const queue = data.walkforward?.queue ?? [];

  return (
    <div className="max-w-4xl mx-auto px-4 py-6 space-y-5">
      <div>
        <h1 className="text-[22px] font-bold tracking-tight">🧪 研究ボード<HelpTip id="lab" /></h1>
        <p className="text-[12px] text-[var(--color-text-secondary)] mt-1 leading-relaxed">
          いま測っていること、養生中、判定済み。宣言 → 測定 → 養生 → 採用 / 棄却 / 地図、の一本道。棄却も消しません — 何が効かなかったかは資産です。
        </p>
      </div>

      {/* 現在地のサマリ: 4つの数字だけ */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {[
          { label: "宣言済み・測定前", n: by("declared").length, color: STATUS.declared.color },
          { label: "養生中 (工場+台帳)", n: fac("day", "incubating") + fac("mid", "incubating") + fac("surge", "incubating") + queue.length, color: STATUS.incubating.color },
          { label: "採用", n: by("adopted").length, color: STATUS.adopted.color },
          { label: "棄却", n: by("rejected").reduce((s, h) => s + (h.n && h.n <= 50 ? h.n : 1), 0), color: STATUS.rejected.color },
        ].map((c) => (
          <div key={c.label} className="border px-3 py-2" style={{ borderColor: "var(--color-border)", background: "var(--bg-card)" }}>
            <div className="text-[10px] uppercase tracking-[0.12em] text-[var(--color-text-secondary)]" style={MONO}>{c.label}</div>
            <div className="text-[22px] font-black" style={{ ...MONO, color: c.color }}>{c.n}</div>
          </div>
        ))}
      </div>

      {/* 📝 宣言済み (v3) */}
      <Section title={`${STATUS.declared.emoji} いま測ろうとしていること`} color={STATUS.declared.color}
        sub="事前宣言して定義を凍結した仮説。データを見た後に定義は変えない (変えるなら別宣言)">
        {by("declared").map((h) => (
          <div key={h.id} className="py-2 border-b border-white/5 text-[12px]">
            <div className="flex items-baseline gap-2 flex-wrap">
              <span className="text-[10px] px-1.5 rounded" style={{ ...MONO, background: `${STATUS.declared.color}22`, color: STATUS.declared.color }}>{h.id}</span>
              <span className="font-semibold">{h.subject}</span>
              <span className="text-[var(--color-text-secondary)]">× {h.trigger}</span>
              <span className="text-[10px] text-[var(--color-text-secondary)]" style={MONO}>→ {h.horizon}</span>
            </div>
            <div className="text-[11px] text-[var(--color-text-secondary)] mt-0.5">期待: {h.expect}{h.note ? ` — ${h.note}` : ""}</div>
          </div>
        ))}
        {by("declared").length === 0 && <Empty>宣言済みの仮説はありません</Empty>}
      </Section>

      {/* 🌱 養生中 */}
      <Section title={`${STATUS.incubating.emoji} 養生中 — 新しいデータでの答え合わせ待ち`} color={STATUS.incubating.color}
        sub="in-sample で光ったものは、発見後のデータで同じ向きに動くまで信じない">
        <div className="text-[11px] font-semibold mt-1 mb-1">ウォークフォワード台帳 ({queue.length}本)</div>
        {queue.map((q) => (
          <div key={q.id} className="py-1.5 border-b border-white/5 text-[12px] grid gap-x-3 items-center" style={{ gridTemplateColumns: "56px 1fr 120px 90px" }}>
            <span className="text-[10px]" style={MONO}>{q.id}</span>
            <span className="truncate">{q.label} <span className="text-[var(--color-text-secondary)] text-[10px]">({q.horizon}日・期待{q.expect})</span></span>
            <span className="text-[10px] text-[var(--color-text-secondary)]" style={MONO}>判定 {q.evaluateAfter}</span>
            <div className="h-1.5 rounded bg-white/10 overflow-hidden" title={`新データ ${q.usableDays}日 / 必要 60日`}>
              <div className="h-full" style={{ width: `${Math.min(100, q.progressPct)}%`, background: STATUS.incubating.color }} />
            </div>
          </div>
        ))}
        <div className="text-[11px] font-semibold mt-3 mb-1">パターン工場の候補</div>
        <div className="text-[12px] grid grid-cols-3 gap-2" style={MONO}>
          {[["day", "日次 (翌日の型)"], ["mid", "中期 (5/20日)"], ["surge", "急騰 (+8%)"]].map(([k, label]) => (
            <div key={k} className="border px-2 py-1.5" style={{ borderColor: "var(--color-border)" }}>
              <div className="text-[10px] text-[var(--color-text-secondary)]">{label}</div>
              <div>養生 {fac(k, "incubating")} · 昇格 {fac(k, "promoted")} · 引退 {fac(k, "retired")}</div>
            </div>
          ))}
        </div>
        {by("incubating").map((h) => <Card key={h.id} h={h} />)}
      </Section>

      {/* ✅ 採用 */}
      <Section title={`${STATUS.adopted.emoji} 採用 — 売買に使ってよいと判定されたもの`} color={STATUS.adopted.color}>
        {by("adopted").length === 0
          ? <Empty>まだありません。20本の単一条件、6,000通りの掛け合わせ、いずれも採用ゼロ。これは正直な現在地です</Empty>
          : by("adopted").map((h) => <Card key={h.id} h={h} />)}
      </Section>

      {/* 🗺 地図 */}
      <Section title={`${STATUS.map.emoji} 地図 — 売買シグナルではないが、実測で分かった基礎確率`} color={STATUS.map.color}
        sub="「こういう時はこうなりがち」の記述。予測でも推奨でもない">
        {by("map").map((h) => <Card key={h.id} h={h} />)}
      </Section>

      {/* ❌ 棄却 */}
      <Section title={`${STATUS.rejected.emoji} 棄却 — 効かなかったこと`} color={STATUS.rejected.color}
        sub="消さない。同じ穴に二度落ちないための記録"
        right={<button onClick={() => setShowRejected(!showRejected)} className="text-[10px] text-[var(--color-text-secondary)]">{showRejected ? "たたむ" : `${by("rejected").length}件を表示`}</button>}>
        {showRejected && by("rejected").map((h) => <Card key={h.id} h={h} />)}
      </Section>

      <p className="text-[10px] text-[var(--color-text-secondary)] opacity-70 leading-relaxed">
        判定の掟: 同じ日×同じ規模の統制群と比べる / 保有窓の重なりを補正した t / 前半後半で符号が揃わないものは捨てる / 採用は |t|≥3 かつ養生60日を通過したものだけ。
        {data.opsWorst && data.opsWorst !== "ok" && <span> ⚠ データ基盤に {data.opsWorst} があります (<Link href="/ops" className="underline">/ops</Link>)</span>}
      </p>
    </div>
  );
}

function Section({ title, color, sub, right, children }: { title: string; color: string; sub?: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="rounded-lg" style={{ background: "var(--bg-card)", border: `1px solid ${color}33` }}>
      <div className="px-4 py-2 flex items-center gap-2" style={{ background: `${color}10` }}>
        <span className="text-[13px] font-bold" style={{ color }}>{title}</span>
        {sub && <span className="text-[10px] text-[var(--color-text-secondary)] hidden sm:inline">— {sub}</span>}
        <div className="flex-1" />
        {right}
      </div>
      <div className="px-4 py-2">{children}</div>
    </section>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="text-[11px] text-[var(--color-text-secondary)] py-2">{children}</div>;
}

function Card({ h }: { h: Hypo }) {
  const st = STATUS[h.status];
  return (
    <div className="py-2 border-b border-white/5 text-[12px]">
      <div className="flex items-baseline gap-2 flex-wrap">
        <span className="text-[10px] px-1.5 rounded" style={{ ...MONO, background: `${st.color}22`, color: st.color }}>{h.id}</span>
        <span className="font-semibold">{h.title}</span>
        <span className="text-[10px] text-[var(--color-text-secondary)]" style={MONO}>{h.grp}</span>
        {h.measuredAt && <span className="text-[10px] text-[var(--color-text-secondary)]" style={MONO}>測定 {h.measuredAt}</span>}
      </div>
      {(h.n != null || h.effect != null || h.tStat != null) && (
        <div className="text-[11px] mt-0.5 flex gap-3 flex-wrap" style={MONO}>
          {h.n != null && <span>n={h.n.toLocaleString()}</span>}
          {h.effect != null && <span>効果 {fmt(h.effect)}%</span>}
          {h.tStat != null && <span>t={fmt(h.tStat, 2, false)}</span>}
          {h.h1 != null && h.h2 != null && <span>前半/後半 {fmt(h.h1)} / {fmt(h.h2)}</span>}
        </div>
      )}
      {h.note && <div className="text-[11px] text-[var(--color-text-secondary)] mt-0.5 leading-relaxed">{h.note}</div>}
      {h.link && h.link.startsWith("/") && <Link href={h.link} className="text-[10px]" style={{ color: "var(--color-accent, #00f0ff)" }}>→ 画面で見る</Link>}
    </div>
  );
}
