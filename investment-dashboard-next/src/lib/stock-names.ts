/**
 * 🏷 銘柄名の解決 (クライアント用)
 *
 * 問題 (2026-08-14 に報告):
 *   ウォールームや通知で銘柄名がコードのまま表示されることがあった。
 *   原因は NAME_MAP が【静的な定数 (日経225 + STOCK_LIST) だけ】で
 *   数百銘柄しか持っていなかったこと。おすすめは全4,000銘柄超から出るため、
 *   定数リストに無い銘柄はコード表示に落ちていた。
 *
 * 解決:
 *   起動時に一度だけ全銘柄マスタ (4,400超) を取りに行き、静的リストに重ねる。
 *   localStorage に置いて次回以降は即座に名前が出るようにする。
 *   取得に失敗しても静的リストで動く (名前が出ないだけで壊れない)。
 */

// v2: 2026-08-28 マスタ3ヶ月放置が発覚して更新した際、旧キャッシュを無効化するため版を上げた
const LS_KEY = "cavka_stock_names_v2";
const TTL_MS = 3 * 24 * 3600 * 1000;   // マスタは週次更新なので3日で取り直す

let runtime: Map<string, string> | null = null;
let loading: Promise<Map<string, string>> | null = null;
const listeners = new Set<() => void>();

interface Cached { at: number; entries: [string, string][] }

/** 静的リストを土台に、取得済みのマスタを重ねた Map を返す (同期・即時) */
export function getNameMap(base?: Map<string, string>): Map<string, string> {
  if (!runtime) {
    runtime = new Map(base ?? []);
    // localStorage にあれば即座に重ねる (初回描画からフル解決される)
    try {
      const raw = typeof window !== "undefined" ? localStorage.getItem(LS_KEY) : null;
      if (raw) {
        const c = JSON.parse(raw) as Cached;
        if (Date.now() - c.at < TTL_MS) for (const [t, n] of c.entries) runtime.set(t, n);
      }
    } catch { /* 壊れていたら無視して静的リストで動く */ }
  } else if (base) {
    // 静的リストは上書きしない (既に入っている名前を消さない)
    for (const [t, n] of base) if (!runtime.has(t)) runtime.set(t, n);
  }
  return runtime;
}

/** 名前を1件引く。未知ならコードをそのまま返す */
export function nameOf(ticker: string, base?: Map<string, string>): string {
  return getNameMap(base).get(ticker) ?? ticker;
}

/** マスタが更新されたときに再描画したいコンポーネント用 */
export function onNamesUpdated(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * 全銘柄マスタを取りに行って runtime に重ねる。
 * 何度呼んでも実際の取得は1回だけ。キャッシュが新しければ何もしない。
 */
export async function ensureStockNames(base?: Map<string, string>): Promise<Map<string, string>> {
  const map = getNameMap(base);
  try {
    const raw = typeof window !== "undefined" ? localStorage.getItem(LS_KEY) : null;
    if (raw) {
      const c = JSON.parse(raw) as Cached;
      if (Date.now() - c.at < TTL_MS && c.entries.length > 0) return map;
    }
  } catch { /* 判定できなければ取りに行く */ }

  if (loading) return loading;
  loading = (async () => {
    try {
      const res = await fetch("/api/stocks/master");
      if (res.ok) {
        const j = await res.json();
        const stocks = (j?.stocks ?? []) as { ticker: string; name: string }[];
        const entries: [string, string][] = [];
        for (const s of stocks) {
          if (!s?.ticker || !s?.name) continue;
          map.set(s.ticker, s.name);
          entries.push([s.ticker, s.name]);
        }
        if (entries.length) {
          try { localStorage.setItem(LS_KEY, JSON.stringify({ at: Date.now(), entries } satisfies Cached)); } catch {}
          for (const fn of listeners) fn();
        }
      }
    } catch (e) {
      console.warn("[stock-names] マスタ取得に失敗 (静的リストで継続)", e);
    } finally {
      loading = null;
    }
    return map;
  })();
  return loading;
}
