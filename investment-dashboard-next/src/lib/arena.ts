/**
 * ⚔ Cavka Arena — 模擬売買の対戦場
 *
 * ユーザーの要望 (2026-08-25):
 *   実弾を使わない売買ゲーム。AIキャラ数体と対戦。期間を決めて勝負。
 *   各キャラが「どんな考えでどんなタイミングで売買したか」を残し、
 *   結果がそのままデータ収集になる。時々複数ラウンドやりたい。
 *
 * 設計の芯:
 *  1. 【誠実な約定】注文は引け後にしか出せず、翌営業日の寄り値で約定する。
 *     当日の値動きを見てから当日の値段で買う、というズルを構造的に排除。
 *  2. 【統制群がいる】サイコロくん (ランダム選択) が全員の対戦相手。
 *     彼に勝てない戦略は、戦略ではない — このプロジェクトの流儀そのまま。
 *  3. 【全トレードに理由】ボットは判断時点の根拠を必ず残す。
 *     ラウンド終了後、この日誌がそのまま検証の材料になる。
 *
 * 単位ルール: 1株単位 (単元未満取引と同じ)。コストは約定代金の0.1%。
 */

export const ARENA_COST_PCT = 0.1;

export type PlayerKind = "human" | "bot" | "claude";

export interface ArenaPlayer {
  id: string;            // "you" | "kiyohara" | "inazuma" | "noppo" | "saikoro" | "cavka"
  label: string;
  emoji: string;
  kind: PlayerKind;
  bio: string;           // キャラ紹介 (戦略の宣言 = 事前宣言でもある)
}

export const DEFAULT_ROSTER: ArenaPlayer[] = [
  { id: "you", label: "あなた", emoji: "🧑", kind: "human", bio: "主人公。画面から注文する" },
  {
    id: "kiyohara", label: "清原くん", emoji: "🏔", kind: "bot",
    bio: "NCスクリーナーの実質PER上位6銘柄を初日に買い、あとは動かない。退屈こそ戦略",
  },
  {
    id: "inazuma", label: "イナズマ", emoji: "⚡", kind: "bot",
    bio: "毎晩、短期候補の上位3銘柄へ全乗り換え。回転こそ命。コスト垂れ流し疑惑を検証する係",
  },
  {
    id: "noppo", label: "のっぽさん", emoji: "🌱", kind: "bot",
    bio: "中期候補の上位4銘柄。10営業日ごとに、順位から落ちたものだけ入れ替える",
  },
  {
    id: "saikoro", label: "サイコロくん", emoji: "🎲", kind: "bot",
    bio: "流動性の条件だけ見て、あとはランダムに5銘柄。統制群。彼に勝てなければ戦略に意味はない",
  },
  {
    id: "gachiho", label: "ガチホくん", emoji: "🐢", kind: "bot",
    bio: "毎晩、短期候補の1位を24万円ずつ買い足し、ラウンド終了まで絶対に売らない。イナズマのバグ (売り忘れて買い続けた) から生まれたキャラ。回転ゼロで候補リストの「入口の価値」だけを測る",
  },
  {
    id: "cavka", label: "Cavka", emoji: "🐦", kind: "claude",
    bio: "セッション参戦型。ユーザーと話すときに市場を見て、理由を書き残しながら注文する生身のプレイヤー",
  },
];

export interface Position { shares: number; avgCost: number; name: string }

export interface PlayerState {
  cash: number;
  positions: Record<string, Position>;   // ticker → position
  /** ボットの内部状態 (のっぽさんの前回リバランス日など) */
  memo: Record<string, unknown>;
}

export interface ArenaGame {
  id?: string;
  name: string;
  startDate: string;       // YYYY-MM-DD (この日の寄りから約定開始)
  endDate: string;         // この日の引けで清算・確定
  capital: number;
  status: "active" | "finished";
  ownerUid: string;
  roster: ArenaPlayer[];
  players: Record<string, PlayerState>;
  createdAt: string;
  finishedAt?: string;
  /** 百人組手モード (100体サバイバル: NAVが元手の70%を割ったボットは退場) */
  mode?: "battle100";
  /** サイコロくんの再現性のための乱数種 */
  seed: number;
  tickCount: number;       // 処理済みの営業日数
  lastTickDate?: string;
}

export interface ArenaOrder {
  id?: string;
  playerId: string;
  ticker: string;
  name: string;
  side: "buy" | "sell";
  shares: number;
  reasons: string[];
  placedAt: string;        // ISO
  status: "pending" | "filled" | "rejected";
  fillDate?: string;
  fillPrice?: number;
  fillAmount?: number;     // 約定代金 (コスト込みの現金変化額)
  rejectReason?: string;
}

export interface DayPrice { open: number; close: number; name?: string }

/** mulberry32 — ゲームごと・日ごとに再現可能な乱数 */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** 保有の時価評価 */
export function navOf(state: PlayerState, closes: Map<string, number>): number {
  let nav = state.cash;
  for (const [t, p] of Object.entries(state.positions)) {
    const c = closes.get(t);
    nav += p.shares * (c ?? p.avgCost);   // 値が取れない日は取得単価で代用 (異常日の暴れ防止)
  }
  return Math.round(nav);
}

/**
 * 注文を寄り値で約定させ、状態を更新する。
 * 売りを先に処理する (乗り換え注文で売却代金を買いに使えるように)。
 * 現金不足の買いは【株数を減らして部分約定】、それも無理なら拒否。
 */
export function executeOrders(
  state: PlayerState,
  orders: ArenaOrder[],
  prices: Map<string, DayPrice>,
  fillDate: string,
): ArenaOrder[] {
  const done: ArenaOrder[] = [];
  const sorted = [...orders].sort((a, b) => (a.side === b.side ? 0 : a.side === "sell" ? -1 : 1));
  for (const o of sorted) {
    const px = prices.get(o.ticker);
    if (!px || !(px.open > 0)) {
      done.push({ ...o, status: "rejected", rejectReason: "約定日の価格が取得できない (休場/上場廃止?)" });
      continue;
    }
    if (o.side === "sell") {
      const held = state.positions[o.ticker]?.shares ?? 0;
      const shares = Math.min(o.shares, held);
      if (shares <= 0) { done.push({ ...o, status: "rejected", rejectReason: "保有なし" }); continue; }
      const gross = shares * px.open;
      const net = gross * (1 - ARENA_COST_PCT / 100);
      state.cash += net;
      const rest = held - shares;
      if (rest <= 0) delete state.positions[o.ticker];
      else state.positions[o.ticker].shares = rest;
      done.push({ ...o, shares, status: "filled", fillDate, fillPrice: px.open, fillAmount: Math.round(net) });
    } else {
      const unitCost = px.open * (1 + ARENA_COST_PCT / 100);
      let shares = o.shares;
      if (shares * unitCost > state.cash) shares = Math.floor(state.cash / unitCost);
      if (shares <= 0) { done.push({ ...o, status: "rejected", rejectReason: "現金不足" }); continue; }
      const cost = shares * unitCost;
      state.cash -= cost;
      const prev = state.positions[o.ticker];
      if (prev) {
        const totalShares = prev.shares + shares;
        prev.avgCost = (prev.avgCost * prev.shares + px.open * shares) / totalShares;
        prev.shares = totalShares;
      } else {
        state.positions[o.ticker] = { shares, avgCost: px.open, name: o.name };
      }
      done.push({ ...o, shares, status: "filled", fillDate, fillPrice: px.open, fillAmount: -Math.round(cost) });
    }
  }
  return done;
}

/** ボットの発注意思 (約定は翌営業日の寄り) */
export interface BotIntent { ticker: string; name: string; side: "buy" | "sell"; weightPct?: number; shares?: number; reasons: string[] }

export interface BotContext {
  game: ArenaGame;
  state: PlayerState;
  nav: number;
  today: string;
  tickCount: number;
  closes: Map<string, number>;                        // 今日の引け値 (株数見積り用)
  shortPicks: { ticker: string; name: string; reasons: string[] }[];
  midPicks: { ticker: string; name: string; reasons: string[] }[];
  kiyoharaPicks: { ticker: string; name: string; reasons: string[] }[];
  liquidUniverse: { ticker: string; name: string }[]; // サイコロくん用
  /** 百人組手の追加コンテキスト */
  worstToday: { ticker: string; name: string; dayChangePct: number }[];  // 当日下落率上位 (逆張り流用)
  regimeLow60: number | null;                                            // 洗い流し% (潮読み流用)
}

/** 意思(weight指定)を株数注文に変換 */
export function intentsToOrders(intents: BotIntent[], ctx: BotContext, playerId: string): ArenaOrder[] {
  const orders: ArenaOrder[] = [];
  for (const it of intents) {
    let shares = it.shares ?? 0;
    if (!shares && it.side === "buy" && it.weightPct) {
      const close = ctx.closes.get(it.ticker);
      if (!close || close <= 0) continue;
      shares = Math.floor((ctx.nav * it.weightPct / 100) / close);
    }
    if (it.side === "sell" && !shares) shares = ctx.state.positions[it.ticker]?.shares ?? 0;
    if (shares <= 0) continue;
    orders.push({
      playerId, ticker: it.ticker, name: it.name, side: it.side, shares,
      reasons: it.reasons, placedAt: new Date().toISOString(), status: "pending",
    });
  }
  return orders;
}

// ── 各キャラの頭脳 ──────────────────────────────

export function kiyoharaBot(ctx: BotContext): BotIntent[] {
  // 初日に6銘柄を等ウェイトで買い、あとは何もしない。それが宣言。
  if (Object.keys(ctx.state.positions).length > 0) return [];
  if (ctx.state.cash < ctx.game.capital * 0.5) return [];
  return ctx.kiyoharaPicks.slice(0, 6).map((p) => ({
    ticker: p.ticker, name: p.name, side: "buy" as const, weightPct: 16,
    reasons: [`初日の仕込み: ${p.reasons[0] ?? "NCスクリーナー上位"}`, "以後ラウンド終了まで動かない (宣言どおり)"],
  }));
}

export function inazumaBot(ctx: BotContext): BotIntent[] {
  const intents: BotIntent[] = [];
  // 全部売る
  for (const [t, p] of Object.entries(ctx.state.positions)) {
    intents.push({ ticker: t, name: p.name, side: "sell", reasons: ["毎晩の全乗り換え (回転こそ命)"] });
  }
  // 今日の短期上位3を買う
  for (const p of ctx.shortPicks.slice(0, 3)) {
    intents.push({ ticker: p.ticker, name: p.name, side: "buy", weightPct: 31, reasons: [p.reasons[0] ?? "短期候補上位"] });
  }
  return intents;
}

export function noppoBot(ctx: BotContext): BotIntent[] {
  const REBALANCE_EVERY = 10;
  const last = (ctx.state.memo.lastRebalanceTick as number | undefined) ?? -999;
  if (ctx.tickCount - last < REBALANCE_EVERY && Object.keys(ctx.state.positions).length > 0) return [];
  ctx.state.memo.lastRebalanceTick = ctx.tickCount;

  const target = ctx.midPicks.slice(0, 4);
  const keepSet = new Set(ctx.midPicks.slice(0, 8).map((p) => p.ticker));
  const intents: BotIntent[] = [];
  for (const [t, p] of Object.entries(ctx.state.positions)) {
    if (!keepSet.has(t)) intents.push({ ticker: t, name: p.name, side: "sell", reasons: ["中期候補の上位8位から陥落 → 入れ替え"] });
  }
  for (const p of target) {
    if (!ctx.state.positions[p.ticker]) {
      intents.push({ ticker: p.ticker, name: p.name, side: "buy", weightPct: 24, reasons: [p.reasons[0] ?? "中期候補上位"] });
    }
  }
  return intents;
}

export function saikoroBot(ctx: BotContext): BotIntent[] {
  const rand = rng(ctx.game.seed ^ hashStr(ctx.today));
  const pick = () => ctx.liquidUniverse[Math.floor(rand() * ctx.liquidUniverse.length)];
  const held = Object.keys(ctx.state.positions);
  const intents: BotIntent[] = [];
  if (held.length === 0) {
    const chosen = new Set<string>();
    while (chosen.size < 5 && chosen.size < ctx.liquidUniverse.length) {
      const p = pick();
      if (p && !chosen.has(p.ticker)) {
        chosen.add(p.ticker);
        intents.push({ ticker: p.ticker, name: p.name, side: "buy", weightPct: 19, reasons: ["🎲 ランダム選択 (統制群)。理由はない。それが理由"] });
      }
    }
    return intents;
  }
  // 10営業日ごとに1銘柄だけ入れ替え (回転コストを他キャラと揃えるため)
  const last = (ctx.state.memo.lastShuffleTick as number | undefined) ?? 0;
  if (ctx.tickCount - last < 10) return [];
  ctx.state.memo.lastShuffleTick = ctx.tickCount;
  const out = held[Math.floor(rand() * held.length)];
  intents.push({ ticker: out, name: ctx.state.positions[out].name, side: "sell", reasons: ["🎲 ランダム入れ替え (売り)"] });
  const p = pick();
  if (p && !ctx.state.positions[p.ticker]) {
    intents.push({ ticker: p.ticker, name: p.name, side: "buy", weightPct: 19, reasons: ["🎲 ランダム入れ替え (買い)"] });
  }
  return intents;
}

export function gachihoBot(ctx: BotContext): BotIntent[] {
  // 毎晩、まだ持っていない短期候補の最上位を【元手の8% (固定額)】だけ買う。売らない。
  // レバレッジは効かない: 現金が尽きたら (1口分を切ったら) 静かに満タンで待つ。
  const slice = ctx.game.capital * 0.08;
  if (ctx.state.cash < slice) return [];
  const pick = ctx.shortPicks.find((p) => !ctx.state.positions[p.ticker]);
  if (!pick) return [];
  const close = ctx.closes.get(pick.ticker);
  if (!close || close <= 0) return [];
  const shares = Math.floor(slice / close);
  if (shares <= 0) return [];
  return [{
    ticker: pick.ticker, name: pick.name, side: "buy", shares,
    reasons: [pick.reasons[0] ?? "短期候補1位", "🐢 買ったら売らない (宣言)。回転ゼロで入口の価値だけを測る"],
  }];
}

export const BOT_BRAINS: Record<string, (ctx: BotContext) => BotIntent[]> = {
  kiyohara: kiyoharaBot,
  inazuma: inazumaBot,
  noppo: noppoBot,
  saikoro: saikoroBot,
  gachiho: gachihoBot,
};
