/**
 * 🩺 データ基盤の健康診断
 *
 * 思想: cron の自己申告を信じない。【データが実際に届いたか】だけを見る。
 *   2026-08-12 の夕方配信は、cron は成功を返しながら LINE には届いていなかった。
 *   自己申告型の監視ではあれを検知できない。
 *   「最後にデータが入った日 vs 入っているべき日」の差だけが嘘をつかない。
 *
 * 判定:
 *   ok    … 想定どおり最新
 *   warn  … 1周期ぶん遅れている (休日ずれ等の可能性)
 *   error … 2周期以上止まっている = 要調査
 */

export type OpsStatus = "ok" | "warn" | "error" | "unknown";

export interface OpsCheck {
  key: string;
  label: string;
  /** 何が作っているか (止まったとき何を直せばいいかを画面に出すため) */
  producer: string;
  kind: "bq" | "firestore";
  /** bq: テーブル名 / firestore: meta ドキュメントID */
  ref: string;
  /** bq の日付列 */
  dateCol?: string;
  /** firestore の日付候補フィールド (先に見つかったものを使う) */
  dateFields?: string[];
  cadence: "weekday" | "daily" | "weekly" | "manual";
  /** 許容遅れ (営業日)。これを超えると warn、2倍を超えると error */
  maxLagDays: number;
  /** 止まったときに何が困るか */
  impact: string;
}

export const OPS_CHECKS: OpsCheck[] = [
  // ── 毎日動くべきもの ──
  {
    key: "daily_features", label: "日次特徴量", producer: "cron/daily-features (JST17:00)",
    kind: "bq", ref: "daily_features", dateCol: "date", cadence: "weekday", maxLagDays: 2,
    impact: "候補生成・パターン工場・全検定の土台。止まると全部が古い数字で動く",
  },
  {
    key: "jsf_balance", label: "日証金 貸借残高", producer: "cron/jsf-balance (JST20:00)",
    kind: "bq", ref: "jsf_balance", dateCol: "date", cadence: "weekday", maxLagDays: 3,
    impact: "需給データ。過去日を後から取れないので、止まった日は永久に欠測になる",
  },
  {
    key: "labeled", label: "ラベル付き特徴量", producer: "cron/pattern-incubate (JST18:00)",
    kind: "bq", ref: "daily_features_labeled", dateCol: "date", cadence: "weekday", maxLagDays: 4,
    impact: "パターン工場の学習データ",
  },
  {
    key: "why_daily", label: "なぜ動いたか記録", producer: "cron/why-snapshot",
    kind: "bq", ref: "why_daily", dateCol: "date", cadence: "weekday", maxLagDays: 4,
    impact: "値動きの要因分解の履歴",
  },
  {
    key: "rankings", label: "スコアランキング", producer: "cron/score-rankings (JST17:30)",
    kind: "firestore", ref: "score_rankings_latest", dateFields: ["dateKey", "date", "updatedAt"],
    cadence: "weekday", maxLagDays: 3,
    impact: "中期・長期の候補がここから出る。空だと候補ゼロになる",
  },
  {
    key: "ultra_long_rankings", label: "超長期ランキング (10年+)", producer: "cron/ultra-long-rankings (日曜 JST09:00)",
    kind: "firestore", ref: "ultra_long_rankings", dateFields: ["updatedAt"],
    cadence: "weekly", maxLagDays: 10,
    impact: "🌳長期層の候補の物差し。止まると財務体質の採点が古くなる (週1なので急がない)",
  },
  {
    key: "regime", label: "レジーム測定器", producer: "cron/daily-features",
    kind: "firestore", ref: "regime_gauge", dateFields: ["date", "updatedAt"],
    cadence: "weekday", maxLagDays: 3,
    impact: "相場の潮位。現在地コンパスの入力",
  },
  {
    key: "terrain", label: "脆弱地形スコア", producer: "cron/daily-features",
    kind: "firestore", ref: "terrain_latest", dateFields: ["date", "updatedAt"],
    cadence: "weekday", maxLagDays: 3,
    impact: "暴落警報の入力",
  },
  // ── 週次 ──
  {
    key: "market_cap", label: "時価総額", producer: "cron/market-cap (金曜)",
    kind: "bq", ref: "market_cap", dateCol: "date", cadence: "weekly", maxLagDays: 9,
    impact: "清原式 (NC比率・実質PER) の分母",
  },
  {
    key: "net_cash", label: "ネットキャッシュ", producer: "cron/net-cash (金曜)",
    kind: "bq", ref: "net_cash", dateCol: "date", cadence: "weekly", maxLagDays: 9,
    impact: "清原式スクリーニング",
  },
  {
    // 2026-08-29 追加。JPXサイトには直近6週分しか残らず、止まる = 過去が消える (日証金と同型)
    key: "investor_flows", label: "投資部門別売買状況", producer: "cron/investor-flows (金曜07:00)",
    kind: "bq", ref: "investor_flows", dateCol: "weekEnd", cadence: "weekly", maxLagDays: 12,
    impact: "外国人・個人・信託などの週次需給。H04-H09の検定と将来の需給分析の土台",
  },
  {
    // 2026-08-28: 3ヶ月放置が発覚 (581A等の新規上場銘柄がコード表示になる原因)。
    // 週次cron化と同時に監視対象へ。
    key: "stock_master", label: "銘柄マスタ (名前解決)", producer: "cron/stock-master (日曜08:00)",
    kind: "firestore", ref: "jpStockMaster", dateFields: ["updatedAt"],
    cadence: "weekly", maxLagDays: 10,
    impact: "新規上場銘柄の名前が全画面でコード表示になる",
  },
  // ── 手動・不定期 ──
  {
    // 2026-08-14 に手動から cron へ移した。手動のままだと 12月の判定日に
    // 中身が古く、新データの観測が0のまま判定が始まらない (静かな失敗) ため。
    key: "margin_panel", label: "需給検定パネル", producer: "cron/margin-panel (JST20:30)",
    kind: "bq", ref: "margin_panel", dateCol: "entryDate", cadence: "weekday", maxLagDays: 3,
    impact: "ウォークフォワード判定の土台。古いと12月の答え合わせが永久に始まらない",
  },
  {
    key: "pattern_daily", label: "パターン答え合わせ", producer: "cron/pattern-outcomes (JST20:45)",
    kind: "bq", ref: "pattern_daily_v2", dateCol: "date", cadence: "weekday", maxLagDays: 3,
    impact: "パターンメニューの実測成績。止まると「意見」だけの図鑑に戻る",
  },
  {
    // 2026-10-13: 手動のまま 8/13 から2ヶ月放置 → cron 化 (毎週土曜)
    key: "range_loops", label: "箱往復スクリーナー", producer: "cron/range-loops (土曜09:30)",
    kind: "bq", ref: "range_loops", dateCol: "asOf", cadence: "weekly", maxLagDays: 10,
    impact: "値動きの地図 (売買シグナルではない)",
  },
];

/** 土日を除いた日数差 */
export function businessDaysBetween(fromIso: string, toIso: string): number {
  const a = new Date(fromIso + "T00:00:00Z");
  const b = new Date(toIso + "T00:00:00Z");
  if (b <= a) return 0;
  let n = 0;
  const d = new Date(a);
  while (d < b) {
    d.setUTCDate(d.getUTCDate() + 1);
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) n++;
  }
  return n;
}

export function statusOf(check: OpsCheck, lastDate: string | null, todayIso: string): {
  status: OpsStatus; lagDays: number | null; detail: string;
} {
  if (!lastDate) {
    return { status: "unknown", lagDays: null, detail: "データが見つかりません" };
  }
  const lag = businessDaysBetween(lastDate, todayIso);
  if (lag <= check.maxLagDays) {
    return { status: "ok", lagDays: lag, detail: `最新 ${lastDate} (${lag}営業日前)` };
  }
  if (lag <= check.maxLagDays * 2) {
    return { status: "warn", lagDays: lag, detail: `${lastDate} で止まっています (${lag}営業日前・許容${check.maxLagDays}日)` };
  }
  return { status: "error", lagDays: lag, detail: `${lastDate} から更新されていません (${lag}営業日前)` };
}

export const STATUS_ORDER: Record<OpsStatus, number> = { error: 0, unknown: 1, warn: 2, ok: 3 };
