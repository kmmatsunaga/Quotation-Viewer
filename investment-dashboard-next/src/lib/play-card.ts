/**
 * 🗺 作戦カード — 保有 (と買う前の候補) 1 銘柄につき 1 枚。「入った理由・出口・期限・前提」を先に書く。
 *
 * 2026-12-08: ユーザーの方針転換 (デイトレ → ①スイング〜中期 ②長期) に合わせて作成。
 * 背景の実測:
 *  - 中期おすすめは「持ち続け」で負け、「10 営業日で降りる」とほぼ ±0〜+1% (scripts/recommend-exit-sim.mts)。
 *    効くのは利確/撤退の水準より【期限】。だからスイングのカードは期限を必ず持つ。
 *  - シナリオ / 買い方の設計 / if-then は別ページに置いた結果、登録 0 件だった。
 *    → カードは資産ページの保有行に直接置く。初期値つきで 1 タップで作れる。
 *
 * このファイルは純粋ロジック (画面・cron の両方から使う)。Firestore と通信はしない。
 * Cavka は注文を出さない。見張って、本人が決めた線に触れた時だけ、本人の言葉を返す。
 */

export type PlayCardMode = "swing" | "long";

export interface PlayCard {
  /** ドキュメント ID = ticker (1 銘柄 1 枚) */
  ticker: string;
  name: string;
  market: string;
  mode: PlayCardMode;
  /** 入った理由 (本人の言葉。通知でそのまま返す) */
  reason: string;
  /** 基準価格 (作成時の平均単価。未保有なら作成時の株価) */
  entryPrice: number | null;
  /** 利確の線 (円)。null = 決めない */
  takeProfit: number | null;
  /** 撤退の線 (円)。null = 値段では動かさない */
  stopLoss: number | null;
  /** 期限 YYYY-MM-DD (スイング)。この日までに決着しなければ降りるかを決め直す */
  deadline: string | null;
  /** 点検日 YYYY-MM-DD (長期: 次の決算など)。この日に前提を点検する */
  reviewDate: string | null;
  /** 前提 (長期: なぜ持ち続けるのか) */
  thesis: string;
  /** 前提が崩れる条件 (これが起きたら持つ理由がなくなる) */
  breakIf: string;
  status: "active" | "closed";
  /** holding = 保有に付けたカード (売り切ったら見張りが自動で閉じる) / watch = 買う前の候補 */
  source?: "holding" | "watch";
  /** 通知済みの記録: イベントキー → 最後に通知した日 (YYYY-MM-DD) */
  notified?: Record<string, string>;
  createdAt?: unknown;
  updatedAt?: unknown;
}

/** 見張りに使う相場の断面 */
export interface CardQuote {
  ticker: string;
  price: number;
  prevClose: number | null;
  dayHigh: number | null;
  dayLow: number | null;
  /** 25 日移動平均 (当日を含まない確定足) */
  sma25: number | null;
  /** 25 日線からの距離 (%) */
  dist25Pct: number | null;
  /** 価格の日付 YYYY-MM-DD (取引所の現地日付) */
  date: string | null;
}

/**
 * 実測の初期値 (参考)。recommend-exit-sim の結果で最も安定していた
 * 「+8% 利確 / −8% 撤退 / 10 営業日」。有意ではない (t≈1.6) ので、あくまで出発点。
 */
export const SWING_DEFAULT = { tpPct: 8, slPct: 8, days: 10 } as const;

// ── 営業日 (土日のみ除外。祝日は見ない = 期限が 1〜2 日早く来ることがある) ──

export function addBusinessDays(from: string, n: number): string {
  const d = new Date(`${from}T00:00:00Z`);
  let left = n;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) left--;
  }
  return d.toISOString().slice(0, 10);
}

/** from → to の営業日数 (to が先なら正、過ぎていれば負)。同日は 0 */
export function businessDaysBetween(from: string, to: string): number {
  if (from === to) return 0;
  const sign = to > from ? 1 : -1;
  const a = new Date(`${sign > 0 ? from : to}T00:00:00Z`);
  const end = sign > 0 ? to : from;
  let n = 0;
  while (a.toISOString().slice(0, 10) < end) {
    a.setUTCDate(a.getUTCDate() + 1);
    const w = a.getUTCDay();
    if (w !== 0 && w !== 6) n++;
  }
  return sign * n;
}

export function jstToday(now = new Date()): string {
  return new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 呼び値をざっくり丸める (1,000 円未満は 1 円、それ以上は桁に応じて) */
function roundPrice(p: number): number {
  if (p >= 10000) return Math.round(p / 10) * 10;
  if (p >= 3000) return Math.round(p / 5) * 5;
  return Math.round(p);
}

/** 初期値つきの下書き。数字は本人が直す前提 */
export function draftCard(args: {
  ticker: string; name: string; market: string; mode: PlayCardMode;
  basePrice: number | null; today: string; nextEarnings?: string | null; source?: "holding" | "watch";
}): PlayCard {
  const { ticker, name, market, mode, basePrice, today, nextEarnings } = args;
  const swing = mode === "swing";
  return {
    ticker, name, market, mode,
    reason: "",
    entryPrice: basePrice,
    takeProfit: swing && basePrice ? roundPrice(basePrice * (1 + SWING_DEFAULT.tpPct / 100)) : null,
    stopLoss: swing && basePrice ? roundPrice(basePrice * (1 - SWING_DEFAULT.slPct / 100)) : null,
    deadline: swing ? addBusinessDays(today, SWING_DEFAULT.days) : null,
    reviewDate: !swing ? (nextEarnings ?? null) : null,
    thesis: "",
    breakIf: "",
    status: "active",
    source: args.source ?? "holding",
    notified: {},
  };
}

// ── 現在地 (画面の 1 行表示と通知の両方に使う) ──

export interface CardPosition {
  /** 利確の線まであと何 % (正 = まだ上にある / 0 以下 = 到達済み) */
  toTakeProfitPct: number | null;
  /** 撤退の線まであと何 % (正 = まだ下にある / 0 以下 = 割っている) */
  toStopLossPct: number | null;
  /** 期限まであと何営業日 (負 = 過ぎた) */
  daysToDeadline: number | null;
  /** 点検日まであと何営業日 */
  daysToReview: number | null;
  dist25Pct: number | null;
}

export function positionOf(card: PlayCard, q: Pick<CardQuote, "price" | "dist25Pct"> | null, today: string): CardPosition {
  const p = q?.price ?? null;
  return {
    toTakeProfitPct: p && card.takeProfit ? ((card.takeProfit - p) / p) * 100 : null,
    toStopLossPct: p && card.stopLoss ? ((p - card.stopLoss) / p) * 100 : null,
    daysToDeadline: card.deadline ? businessDaysBetween(today, card.deadline) : null,
    daysToReview: card.reviewDate ? businessDaysBetween(today, card.reviewDate) : null,
    dist25Pct: q?.dist25Pct ?? null,
  };
}

// ── 見張り: 本人が決めた線に触れたか ──

export type CardEventKey = "tp" | "sl" | "sl_near" | "deadline_near" | "deadline" | "review";

export interface CardEvent {
  key: CardEventKey;
  /** 🔴 = 決めた線に触れた / 🟡 = 近い */
  level: "hit" | "near";
  title: string;
  detail: string;
}

/** 撤退線の何 % 手前から「接近」とするか */
export const SL_NEAR_PCT = 2;
/** 同じ状態が続くときの再通知間隔 (日)。毎日は鳴らさない */
const REPEAT_DAYS: Record<CardEventKey, number | null> = {
  tp: null,            // 一度きり (線を変えたら再び鳴る)
  sl: 5,               // 割ったまま持っているなら 5 日おきに思い出させる
  sl_near: 5,
  deadline_near: null,
  deadline: 5,
  review: null,
};

const yen = (v: number) => `${Math.round(v).toLocaleString("ja-JP")}円`;
const pct = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;

function dayDiff(a: string, b: string): number {
  return Math.round((new Date(`${b}T00:00:00Z`).getTime() - new Date(`${a}T00:00:00Z`).getTime()) / 86400000);
}

function canNotify(card: PlayCard, key: CardEventKey, today: string): boolean {
  const last = card.notified?.[key];
  if (!last) return true;
  const rep = REPEAT_DAYS[key];
  if (rep == null) return false;
  return dayDiff(last, today) >= rep;
}

/**
 * カード 1 枚の判定。日中の高値・安値で「触れたか」を見る (終値だけだと、ザラ場で触れて戻った日を見逃す)。
 * 通知済み (notified) を見て、鳴らすべきものだけ返す。
 */
export function evaluateCard(card: PlayCard, q: CardQuote | null, today: string): CardEvent[] {
  if (card.status !== "active") return [];
  const out: CardEvent[] = [];
  const push = (e: CardEvent) => { if (canNotify(card, e.key, today)) out.push(e); };

  if (q && q.price > 0) {
    const hi = q.dayHigh ?? q.price, lo = q.dayLow ?? q.price;
    if (card.takeProfit && hi >= card.takeProfit) {
      push({ key: "tp", level: "hit", title: `利確の線 ${yen(card.takeProfit)} に到達`, detail: `高値 ${yen(hi)} / 現在 ${yen(q.price)}` });
    }
    if (card.stopLoss) {
      if (lo <= card.stopLoss) {
        push({ key: "sl", level: "hit", title: `撤退の線 ${yen(card.stopLoss)} に到達`, detail: `安値 ${yen(lo)} / 現在 ${yen(q.price)}` });
      } else {
        const room = ((q.price - card.stopLoss) / q.price) * 100;
        if (room <= SL_NEAR_PCT) {
          push({ key: "sl_near", level: "near", title: `撤退の線 ${yen(card.stopLoss)} まであと ${room.toFixed(1)}%`, detail: `現在 ${yen(q.price)}` });
        }
      }
    }
  }

  if (card.deadline) {
    const left = businessDaysBetween(today, card.deadline);
    if (left <= 0) {
      push({ key: "deadline", level: "hit", title: left === 0 ? `今日が期限 (${card.deadline})` : `期限 (${card.deadline}) を ${-left} 営業日過ぎています`, detail: "降りるか、期限を決め直すか。" });
    } else if (left <= 2) {
      push({ key: "deadline_near", level: "near", title: `期限 (${card.deadline}) まであと ${left} 営業日`, detail: "" });
    }
  }

  if (card.reviewDate) {
    const left = businessDaysBetween(today, card.reviewDate);
    // 点検日の前営業日と当日 (過ぎたら 1 回だけ)
    if (left <= 1) {
      push({ key: "review", level: left <= 0 ? "hit" : "near", title: left > 0 ? `明日が点検日 (${card.reviewDate})` : left === 0 ? `今日が点検日 (${card.reviewDate})` : `点検日 (${card.reviewDate}) を過ぎています`, detail: "前提を点検して、次の点検日を入れてください。" });
    }
  }
  return out;
}

/** LINE 本文。本人の言葉 (理由・前提) をそのまま返す。指示はしない */
export function buildCardMessage(card: PlayCard, events: CardEvent[], q: CardQuote | null, pnlPct: number | null): string {
  const lines: string[] = [];
  // 🔴 撤退・期限・点検日に触れた / 🟢 利確の線だけに触れた / 🟡 近い
  const hits = events.filter((e) => e.level === "hit");
  const head = hits.length === 0 ? "🟡" : hits.every((e) => e.key === "tp") ? "🟢" : "🔴";
  lines.push(`${head} 作戦カード: ${card.name} (${card.ticker})`);
  for (const e of events) {
    lines.push(`・${e.title}`);
    if (e.detail) lines.push(`  ${e.detail}`);
  }
  const facts: string[] = [];
  if (pnlPct != null) facts.push(`含み損益 ${pct(pnlPct)}`);
  if (q?.dist25Pct != null) facts.push(`25日線から ${pct(q.dist25Pct)}`);
  if (facts.length) lines.push("", facts.join(" / "));
  if (card.reason) lines.push("", `【入った理由 (あなたの言葉)】`, card.reason);
  if (card.mode === "long" && card.thesis) lines.push("", `【前提】`, card.thesis);
  if (card.mode === "long" && card.breakIf) lines.push(`【崩れる条件】`, card.breakIf);
  lines.push("", "※ Cavka は注文を出しません。線はあなたが決めたものです。");
  return lines.join("\n");
}

/** カードの 1 行要約 (ブリーフィング材料・ログ用) */
export function summarizeCard(card: PlayCard): string {
  const parts: string[] = [card.mode === "swing" ? "⚔スイング" : "🏔長期"];
  if (card.takeProfit) parts.push(`利確 ${yen(card.takeProfit)}`);
  if (card.stopLoss) parts.push(`撤退 ${yen(card.stopLoss)}`);
  if (card.deadline) parts.push(`期限 ${card.deadline}`);
  if (card.reviewDate) parts.push(`点検日 ${card.reviewDate}`);
  return parts.join(" / ");
}
