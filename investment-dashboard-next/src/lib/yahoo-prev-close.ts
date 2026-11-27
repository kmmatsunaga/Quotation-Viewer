/**
 * Yahoo v8 chart の「前日終値」の罠
 *
 * meta.chartPreviousClose は「取得した期間 (range) の直前の終値」。range=1d なら前日終値だが、
 * range=3mo なら 3 か月前の終値になる。これを前日比に使うと、2026-11-27 のように
 * 日経平均 −8.9%、日本電波工業 −45% という誤った騰落率が画面に出る。
 *
 * 正しい前日終値は、バー配列の中で「現在値の日付より前の最後の確定終値」。
 * 日足でもイントラデイ足でも同じ手続きで取れる (イントラデイなら前日最終バーの終値)。
 */
export interface YahooChartMetaLike {
  regularMarketTime?: number;
  gmtoffset?: number;
  chartPreviousClose?: number;
  previousClose?: number;
}

export function prevCloseFromBars(
  meta: YahooChartMetaLike | undefined,
  timestamps: number[] | undefined,
  closes: (number | null | undefined)[] | undefined,
): number | null {
  const ts = timestamps ?? [];
  const cs = closes ?? [];
  const off = meta?.gmtoffset ?? 0;
  const dayKey = (t: number) => Math.floor((t + off) / 86400);
  // 現在値の日付。無ければ最後のバーの日付
  const lastT = meta?.regularMarketTime ?? ts[ts.length - 1];
  if (typeof lastT !== "number") return null;
  const today = dayKey(lastT);
  for (let i = Math.min(ts.length, cs.length) - 1; i >= 0; i--) {
    const c = cs[i];
    if (c == null || !(c > 0)) continue;
    if (dayKey(ts[i]) < today) return c;
  }
  return null;
}

/** バーから取れなければ meta に落ちる (range=1d のときは chartPreviousClose が正しい) */
export function prevCloseFromChart(
  meta: YahooChartMetaLike | undefined,
  timestamps: number[] | undefined,
  closes: (number | null | undefined)[] | undefined,
): number | null {
  return prevCloseFromBars(meta, timestamps, closes) ?? meta?.previousClose ?? meta?.chartPreviousClose ?? null;
}
