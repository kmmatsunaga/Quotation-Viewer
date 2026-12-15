"use client";

/**
 * 🕯 パターン該当銘柄のミニチャート (2026-12-15 ユーザー要望)
 *
 * パターン画面の軸 (⚡短期 / 🌱中期 / 🏔長期 / 🗻超長期) と同じ足・同じ移動平均で描く。
 * 「なぜこのパターンに該当したのか」がチャートの形で確かめられるように、判定に使う 3 本の線を重ねる。
 * 移動平均が左端から引けるよう、表示より長い期間を取得して右側だけ描く。
 * 画面に入るまで取得しない (該当が 100 銘柄を超えることがあるため)。
 */

import { useEffect, useRef, useState } from "react";

const MONO = { fontFamily: "'JetBrains Mono', monospace" };

export type ChartAxis = "short" | "daily" | "weekly" | "monthly";

const AXIS_CHART: Record<ChartAxis, { label: string; range: string; interval: string; show: number; ma: [number, number, number]; span: string }> = {
  short:   { label: "短期",   range: "6mo", interval: "1d",  show: 60,  ma: [5, 10, 20],  span: "日足 3か月" },
  daily:   { label: "中期",   range: "2y",  interval: "1d",  show: 250, ma: [5, 25, 75],  span: "日足 1年" },
  weekly:  { label: "長期",   range: "5y",  interval: "1wk", show: 156, ma: [13, 26, 52], span: "週足 3年" },
  monthly: { label: "超長期", range: "max", interval: "1mo", show: 120, ma: [12, 36, 60], span: "月足 10年" },
};
const AXIS_ORDER: ChartAxis[] = ["short", "daily", "weekly", "monthly"];
const MA_COLORS = ["#facc15", "#a78bfa", "#4ade80"];

interface Candle { time: number | string; open: number; high: number; low: number; close: number }

// 同じ銘柄・同じ軸は画面内で 1 回だけ取る
const cache = new Map<string, Promise<Candle[] | null>>();
function load(ticker: string, axis: ChartAxis): Promise<Candle[] | null> {
  const key = `${ticker}|${axis}`;
  if (!cache.has(key)) {
    const c = AXIS_CHART[axis];
    cache.set(key, fetch(`/api/stock/${encodeURIComponent(ticker)}?range=${c.range}&interval=${c.interval}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => (j?.candles?.length ? (j.candles as Candle[]).filter((x) => x.close > 0) : null))
      .catch(() => { cache.delete(key); return null; }));
  }
  return cache.get(key)!;
}

/** 出口の目安の線 (画面の軸と同じ軸で見ているときだけ引く) */
export interface ChartGuide { stop: number; target: number }

export default function PatternMiniChart({ ticker, axis: pageAxis, height = 110, guide }: { ticker: string; axis: ChartAxis; height?: number; guide?: ChartGuide | null }) {
  // 画面の軸に追従。カードで切り替えたらその銘柄だけ別の軸にする
  const [own, setOwn] = useState<ChartAxis | null>(null);
  const axis = own ?? pageAxis;
  const [visible, setVisible] = useState(false);
  const [candles, setCandles] = useState<Candle[] | null | undefined>(undefined);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = boxRef.current;
    if (!el || visible) return;
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { setVisible(true); io.disconnect(); } }, { rootMargin: "200px" });
    io.observe(el);
    return () => io.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    setCandles(undefined);
    load(ticker, axis).then((c) => { if (!cancelled) setCandles(c); });
    return () => { cancelled = true; };
  }, [ticker, axis, visible]);

  const cfg = AXIS_CHART[axis];

  return (
    <div ref={boxRef} className="mt-2" onClick={(e) => e.stopPropagation()}>
      <div className="flex gap-0.5 mb-1">
        {AXIS_ORDER.map((a) => (
          <button
            key={a}
            onClick={(e) => { e.stopPropagation(); setOwn(a === pageAxis ? null : a); }}
            className="flex-1 text-[9px] py-0.5 transition-all"
            title={AXIS_CHART[a].span}
            style={{
              ...MONO,
              border: `1px solid ${axis === a ? "var(--color-accent)" : "var(--color-border)"}`,
              color: axis === a ? "var(--color-accent)" : "var(--color-text-secondary)",
              background: axis === a ? "rgba(0,240,255,0.1)" : "transparent",
            }}
          >
            {AXIS_CHART[a].label}
          </button>
        ))}
      </div>
      <div className="rounded overflow-hidden" style={{ background: "rgba(0,0,0,0.25)", border: "1px solid var(--color-border)" }}>
        {candles === undefined ? (
          <div className="flex items-center justify-center text-[10px] text-[var(--color-text-secondary)]" style={{ height, ...MONO }}>...</div>
        ) : candles === null ? (
          <div className="flex items-center justify-center text-[10px] text-[var(--color-text-secondary)]" style={{ height, ...MONO }}>データなし</div>
        ) : (
          <MiniSvg candles={candles} show={cfg.show} ma={cfg.ma} height={height} guide={own == null ? guide : null} />
        )}
      </div>
      <div className="flex gap-2 mt-0.5 text-[8px] text-[var(--color-text-secondary)]" style={MONO}>
        <span>{cfg.span}</span>
        {cfg.ma.map((n, i) => <span key={n} style={{ color: MA_COLORS[i] }}>━{n}</span>)}
      </div>
    </div>
  );
}

function sma(closes: number[], n: number): (number | null)[] {
  const out: (number | null)[] = [];
  let sum = 0;
  for (let i = 0; i < closes.length; i++) {
    sum += closes[i];
    if (i >= n) sum -= closes[i - n];
    out.push(i >= n - 1 ? sum / n : null);
  }
  return out;
}

function MiniSvg({ candles: all, show, ma, height, guide }: { candles: Candle[]; show: number; ma: [number, number, number]; height: number; guide?: ChartGuide | null }) {
  const closesAll = all.map((c) => c.close);
  const mas = ma.map((n) => sma(closesAll, n));
  const start = Math.max(0, all.length - show);
  const cs = all.slice(start);
  const lines = mas.map((m) => m.slice(start));
  if (cs.length === 0) return null;

  const W = 400;
  const PAD = { top: 4, right: 40, bottom: 4, left: 2 };
  const ch = height - PAD.top - PAD.bottom;
  const cw = W - PAD.left - PAD.right;
  let lo = Math.min(...cs.map((c) => c.low)), hi = Math.max(...cs.map((c) => c.high));
  for (const l of lines) for (const v of l) if (v != null) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  if (guide) { lo = Math.min(lo, guide.stop); hi = Math.max(hi, guide.target); }
  const p = (hi - lo) * 0.04; lo -= p; hi += p;
  const yr = hi - lo || 1;
  const step = cw / cs.length;
  const bw = Math.max(0.8, step * 0.65);
  const y = (v: number) => PAD.top + (1 - (v - lo) / yr) * ch;
  const x = (i: number) => PAD.left + i * step + step / 2;
  const last = cs[cs.length - 1].close;
  const up = last >= cs[0].close;
  const tagColor = up ? "#ff3b6b" : "#00d9ff";
  const fmt = (v: number) => (v >= 1000 ? Math.round(v).toLocaleString() : v.toFixed(v >= 100 ? 0 : 1));

  return (
    <svg viewBox={`0 0 ${W} ${height}`} width="100%" height={height} preserveAspectRatio="none">
      {cs.map((c, i) => {
        const color = c.close >= c.open ? "#ff3b6b" : "#00d9ff";
        const top = y(Math.max(c.open, c.close)), bot = y(Math.min(c.open, c.close));
        return (
          <g key={i}>
            <line x1={x(i)} x2={x(i)} y1={y(c.high)} y2={y(c.low)} stroke={color} strokeWidth="0.8" />
            <rect x={x(i) - bw / 2} y={top} width={bw} height={Math.max(0.8, bot - top)} fill={color} />
          </g>
        );
      })}
      {lines.map((l, k) => {
        let d = "";
        l.forEach((v, i) => { if (v != null) d += `${d ? "L" : "M"} ${x(i)} ${y(v)} `; });
        return d ? <path key={k} d={d} stroke={MA_COLORS[k]} strokeWidth="1.1" fill="none" opacity="0.9" /> : null;
      })}
      {guide && (
        <>
          <line x1={PAD.left} x2={W - PAD.right} y1={y(guide.target)} y2={y(guide.target)} stroke="#4ade80" strokeWidth="0.8" strokeDasharray="4,3" />
          <text x={W - PAD.right + 2} y={y(guide.target) + 3} fontSize="7" fill="#4ade80" style={MONO}>利確</text>
          <line x1={PAD.left} x2={W - PAD.right} y1={y(guide.stop)} y2={y(guide.stop)} stroke="#f87171" strokeWidth="0.8" strokeDasharray="4,3" />
          <text x={W - PAD.right + 2} y={y(guide.stop) + 3} fontSize="7" fill="#f87171" style={MONO}>撤退</text>
        </>
      )}
      <line x1={PAD.left} x2={W - PAD.right} y1={y(last)} y2={y(last)} stroke={tagColor} strokeWidth="0.5" strokeDasharray="2,2" opacity="0.6" />
      <rect x={W - PAD.right + 1} y={y(last) - 6} width={PAD.right - 2} height={12} fill={tagColor} opacity="0.9" />
      <text x={W - PAD.right / 2} y={y(last) + 3} fontSize="8" fill="#000" textAnchor="middle" fontWeight="bold" style={MONO}>{fmt(last)}</text>
    </svg>
  );
}
