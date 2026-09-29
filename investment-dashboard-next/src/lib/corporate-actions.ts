/**
 * 🪓 株式分割・併合 (コーポレートアクション) の扱い
 *
 * 2026-09-29 キオクシア (285A) 3:1 分割の日に判明した欠陥:
 *   - 立花の「前日終値」は分割前の値のまま (53,340円) で、騰落率は空になる。
 *     ウォールームは「寄りギャップ −66%」→ 売り優勢と判定していた。
 *   - ポートフォリオの保有 (株数・平均単価) は約定メール由来で、分割では
 *     メールが来ないため 1/3 の評価額に見える。
 *
 * 分割の事実は Yahoo chart API の events.splits が落ち日当日から返す (確認済み)。
 * ここに「疑う → 確かめる → 直す」を集約し、warroom / snapshot cron / 資産 / 同期 が共有する。
 */

import type { TachibanaMarketQuote } from "./tachibana";

export interface SplitEvent {
  ticker: string;
  date: string;   // 落ち日 (JST, YYYY-MM-DD)
  ratio: number;  // 新株数 / 旧株数 (3:1 分割 = 3, 1:10 併合 = 0.1)
  label: string;  // "3:1" のような表示
}

const YF_HEADERS = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" };

function jstDate(unixSec: number): string {
  const d = new Date(unixSec * 1000 + 9 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** 分割イベントの表示ラベル */
export function splitLabel(ratio: number): string {
  if (ratio >= 1) return Number.isInteger(ratio) ? `${ratio}:1` : `${ratio}:1`;
  const inv = 1 / ratio;
  return Number.isInteger(Math.round(inv * 1000) / 1000) ? `1:${Math.round(inv)}` : `1:${inv.toFixed(2)}`;
}

// モジュール内キャッシュ (Vercel の同一インスタンス内で有効)。分割は日に数件、6時間で十分
const cache = new Map<string, { at: number; items: SplitEvent[] }>();
const TTL = 6 * 3600 * 1000;

/**
 * Yahoo から直近 rangeDays 日の分割イベントを取る (JP は .T を付ける)。
 * 月足で取って本体を軽くし、events だけ読む。
 */
export async function fetchSplits(tickers: string[], rangeDays = 400): Promise<SplitEvent[]> {
  const range = rangeDays <= 5 ? "5d" : rangeDays <= 31 ? "1mo" : rangeDays <= 93 ? "3mo" : rangeDays <= 366 ? "1y" : "2y";
  const out: SplitEvent[] = [];
  await Promise.all(
    tickers.map(async (ticker) => {
      const key = `${ticker}|${range}`;
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at < TTL) { out.push(...hit.items); return; }
      try {
        const isJP = /^\d{3,4}[0-9A-Z]?$/.test(ticker);
        const sym = isJP ? `${ticker}.T` : ticker;
        const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=1mo&events=splits`;
        const res = await fetch(url, { headers: YF_HEADERS, next: { revalidate: 3600 } });
        if (!res.ok) return;
        const j = await res.json();
        const ev = (j.chart?.result?.[0]?.events?.splits ?? {}) as Record<string, { date: number; numerator: number; denominator: number }>;
        const items: SplitEvent[] = [];
        for (const s of Object.values(ev)) {
          if (!s.numerator || !s.denominator) continue;
          const ratio = s.numerator / s.denominator;
          items.push({ ticker, date: jstDate(s.date), ratio, label: splitLabel(ratio) });
        }
        cache.set(key, { at: Date.now(), items });
        out.push(...items);
      } catch {}
    }),
  );
  return out;
}

/**
 * 立花の時価に分割の疑いがあれば Yahoo で確かめ、前日終値・前日比を分割後ベースに直す。
 * 疑いの基準: 前日終値 ÷ (始値 or 現在値) が 1.4 倍以上、または 0.7 倍以下。
 * 直した銘柄は Map で返す (カードに 🪓 タグを出すため)。
 */
export async function adjustQuotesForSplits(quotes: TachibanaMarketQuote[]): Promise<Map<string, SplitEvent>> {
  const found = new Map<string, SplitEvent>();
  const suspects = quotes.filter((q) => {
    const ref = q.openPrice ?? q.currentPrice;
    if (!q.prevClose || !ref || q.prevClose <= 0 || ref <= 0) return false;
    const r = q.prevClose / ref;
    return r >= 1.4 || r <= 0.7;
  });
  if (suspects.length === 0) return found;

  const events = await fetchSplits(suspects.map((q) => q.ticker), 5);
  const today = jstDate(Date.now() / 1000);
  for (const q of suspects) {
    const ref = (q.openPrice ?? q.currentPrice)!;
    const observed = q.prevClose! / ref;
    // 直近5日以内のイベントで、観測比率と整合するもの (±25%) を採用
    let ev = events.find((e) => e.ticker === q.ticker && Math.abs(e.ratio / observed - 1) <= 0.25) ?? null;
    if (!ev) {
      // Yahoo が未反映でも、比率が 2/3/4/5/10 (またはその逆数) に近ければ推定で直す
      const CANDIDATES = [2, 3, 4, 5, 10, 0.5, 0.2, 0.1];
      const near = CANDIDATES.find((c) => Math.abs(observed / c - 1) <= 0.08);
      if (near) ev = { ticker: q.ticker, date: today, ratio: near, label: `${splitLabel(near)}?` };
    }
    if (!ev) continue;
    const adjPrev = q.prevClose! / ev.ratio;
    q.prevClose = Math.round(adjPrev * 100) / 100;
    if (q.currentPrice !== null) {
      q.changeAbs = Math.round((q.currentPrice - adjPrev) * 100) / 100;
      q.changePct = Math.round((q.currentPrice / adjPrev - 1) * 10000) / 100;
    }
    found.set(q.ticker, ev);
  }
  return found;
}

/**
 * 約定 (fill) の列に分割を適用する: 落ち日より前の約定は 数量×ratio・単価÷ratio。
 * 楽天のメール由来の保有・ジャーナルを、分割後の株数ベースに揃えるための純関数。
 * ※ 重複排除キー (fillKey) は触らない
 */
export function applySplitsToFills<T extends { ticker: string; executedAt: string; qty: number; price: number }>(
  fills: T[],
  splits: SplitEvent[],
): T[] {
  if (splits.length === 0) return fills;
  return fills.map((f) => {
    let qty = f.qty;
    let price = f.price;
    for (const s of splits) {
      if (s.ticker !== f.ticker) continue;
      if (f.executedAt.slice(0, 10) >= s.date) continue; // 落ち日以降の約定は既に新株数ベース
      qty = Math.round(qty * s.ratio);
      price = price / s.ratio;
    }
    return qty === f.qty && price === f.price ? f : { ...f, qty, price: Math.round(price * 100) / 100 };
  });
}
