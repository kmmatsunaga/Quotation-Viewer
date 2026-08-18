import { getAdminDb } from "./firebase-admin";

export interface JpStockMaster {
  ticker: string;
  name: string;
}

// メモリキャッシュ (Vercel serverless 単一インスタンス内のみ有効)
let memCache: { stocks: JpStockMaster[]; loadedAt: number } | null = null;
const MEM_TTL = 60 * 60 * 1000; // 1時間

/**
 * Firestore の meta/jpStockMaster から全銘柄リストを取得。
 * メモリキャッシュも併用。
 */
/**
 * ティッカー → 銘柄名 の Map (サーバー側)。
 * 全銘柄マスタ (4,400超) を土台にする。
 *
 * 2026-08-14: LINE通知の決算予定が100%コード表示だった。原因は
 * /api/stocks/next-earnings が名前を返しておらず、受け手が
 * `e?.name ?? ticker` で常にティッカーへ落ちていたこと。
 * 名前解決はここに集約して、通知・画面のどちらからも同じ答えが出るようにする。
 */
export async function getJpNameMap(): Promise<Map<string, string>> {
  const stocks = await getCachedJpStocks();
  return new Map(stocks.filter((s) => s?.ticker && s?.name).map((s) => [s.ticker, s.name]));
}

export async function getCachedJpStocks(): Promise<JpStockMaster[]> {
  if (memCache && Date.now() - memCache.loadedAt < MEM_TTL) {
    return memCache.stocks;
  }
  try {
    const db = getAdminDb();
    const snap = await db.collection("meta").doc("jpStockMaster").get();
    if (!snap.exists) return [];
    const data = snap.data();
    const stocks = (data?.stocks ?? []) as JpStockMaster[];
    memCache = { stocks, loadedAt: Date.now() };
    return stocks;
  } catch (err) {
    console.error("Failed to load cached JP stocks:", err);
    return [];
  }
}
