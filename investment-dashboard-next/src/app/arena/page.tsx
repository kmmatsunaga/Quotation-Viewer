"use client";

/**
 * ⚔ Cavka Arena — 模擬売買の対戦場
 *
 * 実弾を使わないラウンド制の売買ゲーム。AIキャラ+Cavka本人と同じ元手で対戦する。
 * 注文は引け後に出して翌営業日の寄りで約定 (ズルできない誠実モデル)。
 * 全プレイヤーの売買に理由が残り、ラウンド終了後はそのまま検証データになる。
 */

import HelpTip from "@/components/HelpTip";
import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@/lib/auth-context";

const MONO = { fontFamily: "'JetBrains Mono', monospace" };

interface Player { id: string; label: string; emoji: string; kind: string; bio: string; species?: string }
interface Position { shares: number; avgCost: number; name: string }
interface PlayerState { cash: number; positions: Record<string, Position>; memo?: { eliminated?: string } }
interface Game {
  id: string; name: string; startDate: string; endDate: string; capital: number;
  status: string; roster: Player[]; players: Record<string, PlayerState>;
  lastTickDate?: string; mode?: string;
}
interface NavPoint { date: string; navs: Record<string, number> }
interface Trade {
  id: string; playerId: string; ticker: string; name: string; side: string;
  shares: number; fillPrice?: number; date?: string; reasons?: string[]; status: string;
}
interface GameSummary { id: string; name: string; startDate: string; endDate: string; status: string; capital: number }

const COLORS: Record<string, string> = {
  you: "#00f0ff", kiyohara: "#4ade80", inazuma: "#facc15",
  noppo: "#a78bfa", saikoro: "#f87171", cavka: "#f472b6",
  gachiho: "#fb923c",
};

/** 🏟 百人組手: 流派ごとの表示メタ */
const SPECIES: Record<string, { label: string; emoji: string; color: string }> = {
  kaiten:   { label: "回転流",     emoji: "⚡", color: "#facc15" },
  swing:    { label: "スイング流", emoji: "🏄", color: "#38bdf8" },
  gachiho:  { label: "ガチホ流",   emoji: "🐢", color: "#fb923c" },
  trend:    { label: "トレンド流", emoji: "🌱", color: "#4ade80" },
  value:    { label: "バリュー流", emoji: "🏔", color: "#a78bfa" },
  gyaku:    { label: "逆張り流",   emoji: "🙃", color: "#f87171" },
  shiodoki: { label: "潮読み流",   emoji: "🌊", color: "#2dd4bf" },
  saikoro:  { label: "サイコロ軍団", emoji: "🎲", color: "#9ca3af" },
};
const playerColor = (p: Player) => COLORS[p.id] ?? (p.species ? SPECIES[p.species]?.color : undefined) ?? "#888";

function yen(v: number): string { return v.toLocaleString() + "円"; }

function NavChart({ history, roster, capital }: { history: NavPoint[]; roster: Player[]; capital: number }) {
  if (history.length < 2) return <div className="text-[11px] text-[var(--color-text-secondary)] py-6 text-center">資産曲線は2営業日目から描かれます</div>;
  const W = 640, H = 200, PAD = 8;
  let min = capital, max = capital;
  for (const h of history) for (const v of Object.values(h.navs)) { min = Math.min(min, v); max = Math.max(max, v); }
  const range = Math.max(1, max - min);
  const x = (i: number) => PAD + (i / (history.length - 1)) * (W - PAD * 2);
  const y = (v: number) => H - PAD - ((v - min) / range) * (H - PAD * 2);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full" style={{ maxHeight: 220 }}>
      <line x1={PAD} x2={W - PAD} y1={y(capital)} y2={y(capital)} stroke="rgba(255,255,255,0.15)" strokeDasharray="4 4" />
      {roster.map((p) => {
        const pts = history.map((h, i) => `${x(i)},${y(h.navs[p.id] ?? capital)}`).join(" ");
        const hero = p.id === "you" || p.id === "cavka";
        const battle = roster.length > 20;
        return <polyline key={p.id} points={pts} fill="none" stroke={playerColor(p)}
          strokeWidth={p.id === "you" ? 2.5 : hero ? 2 : battle ? 0.8 : 1.5}
          opacity={hero ? 1 : battle ? 0.35 : 0.8} />;
      })}
    </svg>
  );
}

export default function ArenaPage() {
  const { user } = useAuth();
  const [games, setGames] = useState<GameSummary[]>([]);
  const [game, setGame] = useState<Game | null>(null);
  const [prices, setPrices] = useState<Record<string, { close: number; date: string }>>({});
  const [nav, setNav] = useState<NavPoint[]>([]);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [pending, setPending] = useState<Trade[]>([]);
  const [sel, setSel] = useState<string | null>(null);      // 選択中プレイヤー
  const [orderTicker, setOrderTicker] = useState("");
  const [orderShares, setOrderShares] = useState("");
  const [orderSide, setOrderSide] = useState<"buy" | "sell">("buy");
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [showAll, setShowAll] = useState(false);           // 百人組手: 全員表示
  const [speciesFilter, setSpeciesFilter] = useState<string | null>(null);

  const authed = useCallback(async (path: string, init?: RequestInit) => {
    const token = await user?.getIdToken();
    return fetch(path, { ...init, headers: { ...(init?.headers ?? {}), Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
  }, [user]);

  const loadList = useCallback(async () => {
    if (!user) return;
    const r = await authed("/api/arena");
    const j = await r.json();
    if (j.ok) {
      setGames(j.games);
      if (!game && j.games.length > 0) void loadGame(j.games[0].id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, authed]);

  const loadGame = useCallback(async (id: string) => {
    const r = await authed(`/api/arena?gameId=${id}`);
    const j = await r.json();
    if (j.ok) { setGame(j.game); setPrices(j.prices ?? {}); setNav(j.navHistory); setTrades(j.trades); setPending(j.pendingOrders); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authed]);

  useEffect(() => { void loadList(); }, [loadList]);

  const createGame = async (mode?: string) => {
    setBusy(true);
    try {
      const r = await authed("/api/arena", { method: "POST", body: JSON.stringify({ action: "create", capital: 3_000_000, months: 3, ...(mode ? { mode } : {}) }) });
      const j = await r.json();
      if (j.ok) { setMsg(mode === "battle100" ? "🏟 百人組手、開幕! 明日の寄りから102名の生存競争が始まります" : "新ラウンド開始! 明日の寄りから約定が始まります"); await loadList(); await loadGame(j.gameId); }
      else setMsg(j.error ?? "作成失敗");
    } finally { setBusy(false); }
  };

  const placeOrder = async () => {
    if (!game || !orderTicker || !(Number(orderShares) >= 1)) return;
    setBusy(true);
    try {
      const r = await authed("/api/arena", {
        method: "POST",
        body: JSON.stringify({ action: "order", gameId: game.id, ticker: orderTicker.trim(), side: orderSide, shares: Number(orderShares) }),
      });
      const j = await r.json();
      setMsg(j.ok ? `注文OK: ${j.order.name} ${orderSide === "buy" ? "買" : "売"}${j.order.shares}株 — 翌営業日の寄りで約定` : (j.error ?? "注文失敗"));
      if (j.ok) { setOrderTicker(""); setOrderShares(""); await loadGame(game.id); }
    } finally { setBusy(false); }
  };

  if (!user) return <div className="max-w-5xl mx-auto px-4 py-8 text-[12px] text-[var(--color-text-secondary)]">ログインしてください</div>;

  const latestNavs = nav.length ? nav[nav.length - 1].navs : {};
  const ranking = game
    ? [...game.roster].sort((a, b) => (latestNavs[b.id] ?? game.capital) - (latestNavs[a.id] ?? game.capital))
    : [];
  const battle = game?.mode === "battle100";
  const isDead = (id: string) => Boolean(game?.players[id]?.memo?.eliminated);
  const survivors = battle ? ranking.filter((p) => p.kind === "bot" && !isDead(p.id)).length : 0;
  const deadCount = battle ? ranking.filter((p) => p.kind === "bot" && isDead(p.id)).length : 0;
  const selPlayer = game?.roster.find((p) => p.id === sel);
  const selState = sel && game ? game.players[sel] : null;
  const selTrades = trades.filter((t) => t.playerId === sel);

  return (
    <div className="max-w-5xl mx-auto px-4 py-6">
      <div className="flex items-center gap-3 flex-wrap mb-1">
        <h1 className="text-[18px] font-bold">⚔ Cavka Arena<HelpTip id="arena" /></h1>
        <button onClick={() => createGame()} disabled={busy}
          className="text-[11px] px-3 py-1 rounded" style={{ background: "rgba(0,240,255,0.12)", color: "var(--color-accent, #00f0ff)" }}>
          + 新ラウンド (300万・3ヶ月)
        </button>
        <button onClick={() => createGame("battle100")} disabled={busy}
          className="text-[11px] px-3 py-1 rounded" style={{ background: "rgba(251,146,60,0.12)", color: "#fb923c" }}>
          🏟 百人組手 (100体サバイバル)
        </button>
        {games.length > 1 && (
          <select className="text-[11px] px-2 py-1 rounded bg-transparent border border-white/10"
            value={game?.id ?? ""} onChange={(e) => void loadGame(e.target.value)}>
            {games.map((g) => <option key={g.id} value={g.id} style={{ color: "#000" }}>{g.name} ({g.status === "active" ? "開催中" : "終了"})</option>)}
          </select>
        )}
      </div>
      <p className="text-[11px] text-[var(--color-text-secondary)] mb-3">
        実弾を使わない模擬戦。注文は<b>翌営業日の寄り値で約定</b> (コスト0.1%)。全員の売買に理由が残ります。
      </p>
      {msg && <div className="text-[11px] mb-2 px-3 py-1.5 rounded" style={{ background: "rgba(0,240,255,0.08)" }}>{msg}</div>}

      {!game ? (
        <div className="text-[12px] text-[var(--color-text-secondary)] py-8 text-center">
          まだラウンドがありません。「+ 新ラウンド」で開幕します。
        </div>
      ) : (
        <>
          <div className="text-[11px] text-[var(--color-text-secondary)] mb-2" style={MONO}>
            {game.name}: {game.startDate} 〜 {game.endDate} / 元手 {yen(game.capital)}
            {game.status === "finished" && <span className="ml-2" style={{ color: "#facc15" }}>🏁 終了</span>}
            {game.lastTickDate && <span className="ml-2">最終更新 {game.lastTickDate}</span>}
          </div>

          {/* 百人組手: 流派スコアボード */}
          {battle && (
            <div className="rounded-lg px-3 py-2 mb-3" style={{ background: "var(--bg-card)", border: "1px solid rgba(251,146,60,0.20)" }}>
              <div className="text-[11px] font-semibold mb-1.5">
                🏟 生存 <span style={MONO}>{survivors}</span> / 退場 <span style={{ color: "#f87171", ...MONO }}>{deadCount}</span>
                <span className="text-[var(--color-text-secondary)] font-normal ml-2">— 資産が元手の70%を割ると退場・清算</span>
              </div>
              <div className="flex gap-1.5 flex-wrap">
                {Object.entries(SPECIES).map(([key, sp]) => {
                  const members = ranking.filter((p) => p.species === key);
                  if (members.length === 0) return null;
                  const alive = members.filter((p) => !isDead(p.id)).length;
                  const navsOf = members.map((p) => latestNavs[p.id] ?? game.capital).sort((a, b) => a - b);
                  const median = navsOf[Math.floor(navsOf.length / 2)];
                  const medPct = (median / game.capital - 1) * 100;
                  const on = speciesFilter === key;
                  return (
                    <button key={key} onClick={() => setSpeciesFilter(on ? null : key)}
                      className="text-[10px] px-2 py-1 rounded"
                      style={{ background: on ? `${sp.color}33` : "rgba(255,255,255,0.04)", border: `1px solid ${on ? sp.color : "rgba(255,255,255,0.08)"}` }}>
                      {sp.emoji}{sp.label} <span style={MONO}>{alive}/{members.length}</span>
                      <span className="ml-1" style={{ ...MONO, color: medPct >= 0 ? "#4ade80" : "#f87171" }}>
                        {medPct >= 0 ? "+" : ""}{medPct.toFixed(1)}%
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* リーダーボード */}
          {battle ? (
            <div className="rounded-lg px-3 py-1.5 mb-3" style={{ background: "var(--bg-card)", border: "1px solid rgba(255,255,255,0.08)" }}>
              {(() => {
                const filtered = speciesFilter ? ranking.filter((p) => p.species === speciesFilter || p.kind !== "bot") : ranking;
                const rankOf = new Map(ranking.map((p, i) => [p.id, i + 1]));
                const rows = showAll || speciesFilter ? filtered : (() => {
                  const head = filtered.slice(0, 10);
                  const tail = filtered.slice(-5).filter((p) => !head.includes(p));
                  const heroes = filtered.filter((p) => (p.id === "you" || p.id === "cavka") && !head.includes(p) && !tail.includes(p));
                  return [...head, ...heroes, ...tail];
                })();
                return (
                  <>
                    {rows.map((p) => {
                      const v = latestNavs[p.id] ?? game.capital;
                      const pnlPct = (v / game.capital - 1) * 100;
                      const dead = isDead(p.id);
                      const hero = p.id === "you" || p.id === "cavka";
                      return (
                        <button key={p.id} onClick={() => setSel(sel === p.id ? null : p.id)}
                          className="w-full text-left grid grid-cols-[34px_1fr_110px_80px] gap-1 items-baseline py-[3px] border-b border-white/5"
                          style={{ background: sel === p.id ? "rgba(0,240,255,0.08)" : undefined, opacity: dead ? 0.45 : 1 }}>
                          <span className="text-[10px]" style={MONO}>{rankOf.get(p.id)}</span>
                          <span className="text-[11px] truncate" style={{ fontWeight: hero ? 700 : 400, color: hero ? playerColor(p) : undefined }}>
                            {dead ? "💀" : p.emoji} {p.label}
                            {dead && <span className="text-[9px] ml-1 text-[var(--color-text-secondary)]">退場 {game.players[p.id]?.memo?.eliminated}</span>}
                          </span>
                          <span className="text-[11px] text-right" style={MONO}>{yen(Math.round(v))}</span>
                          <span className="text-[11px] text-right font-semibold" style={{ ...MONO, color: pnlPct >= 0 ? "#4ade80" : "#f87171" }}>
                            {pnlPct >= 0 ? "+" : ""}{pnlPct.toFixed(1)}%
                          </span>
                        </button>
                      );
                    })}
                    {!speciesFilter && (
                      <button onClick={() => setShowAll(!showAll)} className="w-full text-center text-[10px] py-1.5 text-[var(--color-text-secondary)]">
                        {showAll ? "▲ 上位と下位だけ表示" : `▼ 全${ranking.length}名を表示`}
                      </button>
                    )}
                  </>
                );
              })()}
            </div>
          ) : (
          <div className="grid grid-cols-2 md:grid-cols-3 gap-2 mb-3">
            {ranking.map((p, i) => {
              const v = latestNavs[p.id] ?? game.capital;
              const pnl = v - game.capital;
              return (
                <button key={p.id} onClick={() => setSel(sel === p.id ? null : p.id)}
                  className="text-left rounded-lg px-3 py-2"
                  style={{
                    background: sel === p.id ? "rgba(0,240,255,0.10)" : "var(--bg-card)",
                    border: `1px solid ${sel === p.id ? "rgba(0,240,255,0.4)" : "rgba(255,255,255,0.08)"}`,
                  }}>
                  <div className="flex items-center gap-1.5">
                    <span className="text-[10px] w-4" style={MONO}>{i + 1}</span>
                    <span>{p.emoji}</span>
                    <span className="text-[12px] font-semibold truncate">{p.label}</span>
                  </div>
                  <div className="text-[13px] mt-0.5" style={{ ...MONO, color: COLORS[p.id] }}>{yen(v)}</div>
                  <div className="text-[10px]" style={{ color: pnl >= 0 ? "#4ade80" : "#f87171", ...MONO }}>
                    {pnl >= 0 ? "+" : ""}{yen(pnl)} ({((pnl / game.capital) * 100).toFixed(2)}%)
                  </div>
                </button>
              );
            })}
          </div>
          )}

          {/* 資産曲線 */}
          <div className="rounded-lg px-3 py-2 mb-3" style={{ background: "var(--bg-card)", border: "1px solid rgba(0,240,255,0.10)" }}>
            <NavChart history={nav} roster={game.roster} capital={game.capital} />
            <div className="flex gap-3 flex-wrap text-[10px] text-[var(--color-text-secondary)]">
              {battle
                ? [
                    <span key="you"><span style={{ color: COLORS.you }}>■</span> 🧑あなた</span>,
                    <span key="cavka"><span style={{ color: COLORS.cavka }}>■</span> 🐦Cavka</span>,
                    ...Object.entries(SPECIES).map(([k, sp]) => (
                      <span key={k}><span style={{ color: sp.color }}>■</span> {sp.emoji}{sp.label}</span>
                    )),
                  ]
                : game.roster.map((p) => (
                    <span key={p.id}><span style={{ color: playerColor(p) }}>■</span> {p.emoji}{p.label}</span>
                  ))}
            </div>
          </div>

          {/* 注文フォーム (あなた) */}
          {game.status === "active" && (
            <div className="rounded-lg px-3 py-2.5 mb-3" style={{ background: "var(--bg-card)", border: "1px solid rgba(0,240,255,0.10)" }}>
              <div className="text-[11px] font-semibold mb-1.5">🧑 あなたの注文 (翌営業日の寄りで約定)</div>
              <div className="flex gap-2 flex-wrap items-center">
                <input value={orderTicker} onChange={(e) => setOrderTicker(e.target.value)} placeholder="コード (例 7203)"
                  className="text-[12px] px-2 py-1 rounded bg-transparent border border-white/15 w-28" style={MONO} />
                <input value={orderShares} onChange={(e) => setOrderShares(e.target.value)} placeholder="株数" type="number" min={1}
                  className="text-[12px] px-2 py-1 rounded bg-transparent border border-white/15 w-24" style={MONO} />
                <div className="flex rounded overflow-hidden border border-white/15">
                  {(["buy", "sell"] as const).map((s) => (
                    <button key={s} onClick={() => setOrderSide(s)}
                      className="text-[11px] px-3 py-1"
                      style={{ background: orderSide === s ? (s === "buy" ? "rgba(74,222,128,0.2)" : "rgba(248,113,113,0.2)") : "transparent" }}>
                      {s === "buy" ? "買い" : "売り"}
                    </button>
                  ))}
                </div>
                <button onClick={placeOrder} disabled={busy}
                  className="text-[11px] px-4 py-1 rounded font-semibold" style={{ background: "rgba(0,240,255,0.15)", color: "var(--color-accent,#00f0ff)" }}>
                  注文
                </button>
              </div>
              {pending.filter((o) => o.playerId === "you").length > 0 && (
                <div className="text-[10px] text-[var(--color-text-secondary)] mt-1.5">
                  待機中: {pending.filter((o) => o.playerId === "you").map((o) => `${o.name} ${o.side === "buy" ? "買" : "売"}${o.shares}株`).join(" / ")}
                </div>
              )}
            </div>
          )}

          {/* プレイヤー詳細 */}
          {selPlayer && selState && (
            <div className="rounded-lg px-3 py-2.5 mb-3" style={{ background: "var(--bg-card)", border: "1px solid rgba(0,240,255,0.15)" }}>
              <div className="text-[12px] font-semibold">{selPlayer.emoji} {selPlayer.label}</div>
              <div className="text-[10px] text-[var(--color-text-secondary)] mb-2">{selPlayer.bio}</div>
              {(() => {
                const rows = Object.entries(selState.positions).map(([t, p]) => {
                  const cur = prices[t]?.close ?? null;
                  const mv = cur != null ? p.shares * cur : null;
                  const pnl = cur != null ? (cur - p.avgCost) * p.shares : null;
                  const pnlPct = cur != null ? (cur / p.avgCost - 1) * 100 : null;
                  return { t, p, cur, mv, pnl, pnlPct };
                });
                const mvSum = rows.reduce((a, r) => a + (r.mv ?? r.p.shares * r.p.avgCost), 0);
                const pnlSum = rows.reduce((a, r) => a + (r.pnl ?? 0), 0);
                return (
                  <>
                    <div className="text-[11px] flex gap-4 flex-wrap" style={MONO}>
                      <span>現金 {yen(Math.round(selState.cash))}</span>
                      {rows.length > 0 && <span>保有評価 {yen(Math.round(mvSum))}</span>}
                      {rows.length > 0 && (
                        <span style={{ color: pnlSum >= 0 ? "#4ade80" : "#f87171" }}>
                          評価損益 {pnlSum >= 0 ? "+" : ""}{yen(Math.round(pnlSum))}
                        </span>
                      )}
                    </div>
                    {rows.length > 0 && (
                      <div className="mt-1.5">
                        <div className="hidden md:grid grid-cols-[1fr_90px_90px_110px_130px] gap-1 text-[9px] text-[var(--color-text-secondary)] pb-0.5 border-b border-white/10">
                          <span>銘柄</span><span className="text-right">取得</span><span className="text-right">現在値</span>
                          <span className="text-right">評価額</span><span className="text-right">損益</span>
                        </div>
                        {rows.map(({ t, p, cur, mv, pnl, pnlPct }) => (
                          <div key={t} className="md:grid md:grid-cols-[1fr_90px_90px_110px_130px] gap-1 text-[11px] py-1 border-b border-white/5 items-baseline">
                            <div className="min-w-0">
                              <span className="font-semibold">{p.name}</span>
                              <span className="text-[9px] text-[var(--color-text-secondary)] ml-1" style={MONO}>{t} / {p.shares}株</span>
                            </div>
                            <div className="text-right" style={MONO}>@{Math.round(p.avgCost).toLocaleString()}</div>
                            <div className="text-right" style={MONO}>{cur != null ? Math.round(cur).toLocaleString() : "—"}</div>
                            <div className="text-right" style={MONO}>{mv != null ? Math.round(mv).toLocaleString() + "円" : "—"}</div>
                            <div className="text-right font-semibold" style={{ ...MONO, color: pnl == null ? undefined : pnl >= 0 ? "#4ade80" : "#f87171" }}>
                              {pnl != null ? `${pnl >= 0 ? "+" : ""}${Math.round(pnl).toLocaleString()}円 (${pnlPct! >= 0 ? "+" : ""}${pnlPct!.toFixed(1)}%)` : "—"}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                );
              })()}
              <div className="text-[11px] font-semibold mt-2 mb-1">売買日誌</div>
              {selTrades.length === 0 && <div className="text-[10px] text-[var(--color-text-secondary)]">まだ売買なし</div>}
              {selTrades.slice(0, 15).map((t) => (
                <div key={t.id} className="text-[10px] py-1 border-b border-white/5">
                  <span style={MONO}>{t.date}</span>
                  <span className="ml-1.5" style={{ color: t.side === "buy" ? "#4ade80" : "#f87171" }}>{t.side === "buy" ? "買" : "売"}</span>
                  <span className="ml-1 font-semibold">{t.name}</span>
                  <span className="ml-1" style={MONO}>{t.shares}株 @{t.fillPrice?.toLocaleString()}円</span>
                  {(t.reasons ?? []).map((r, i) => (
                    <div key={i} className="text-[var(--color-text-secondary)] pl-3">└ {r}</div>
                  ))}
                </div>
              ))}
            </div>
          )}

          <div className="text-[9px] text-[var(--color-text-secondary)] opacity-70 leading-relaxed">
            模擬売買であり、実際の取引は発生しません。ボットの判断は保存済みの候補データに基づき、
            全トレードの理由がラウンド終了後の検証データになります。🎲サイコロくんは統制群です —
            彼に勝てなければ、その戦略に意味はありません。
          </div>
        </>
      )}
    </div>
  );
}
