/**
 * 📅 イベント地平線 — 「確定した未来」を先に知る
 *
 * ユーザーの要望 (2026-08-04):
 *   「当ててほしいわけではない。大きな流れの中でそれを読む力が欲しい」
 *
 * 予測できないものは予測しない。代わりに【もう決まっている未来】を並べる。
 * 日程は FRED の公式リリースカレンダーから取得する (推測で日付を書かない)。
 * 各イベントには「過去に実際どれだけ動いたか」の実測分布だけを添える。
 * 確率は出さない — 出せるだけの根拠がないため。
 */

import { nextBusinessDay } from "./jpx-calendar";

export interface MacroEvent {
  date: string;          // JST基準の影響日 (米国発表は翌営業日に効くため+1日する)
  releaseDate: string;   // 現地の発表日
  name: string;          // 「米CPI」など
  releaseId: number;
  daysAhead: number;
}

export interface ReactionStats {
  name: string;
  samples: number;         // 過去何回ぶんか
  meanAbsMovePct: number;  // 日経の平均変動幅 (絶対値)
  maxUpPct: number;
  maxDownPct: number;
  upRate: number;          // 上昇した割合 %
  note: string;
}

export interface EarningsEvent {
  ticker: string;
  name: string;
  date: string;
  daysAhead: number;
  held: boolean;           // 保有しているか
}

export interface EventPlaybook {
  /** 発表前に計算・確認できるもの (これは予想ではなく準備) */
  checkBefore: string[];
  /** 上振れ (予想より強い) の場合の波及経路と代表銘柄 */
  ifHot: string;
  /** 下振れ (予想より弱い) の場合 */
  ifCool: string;
  /** 予想しきれない部分 — ここは明記する。読めるふりをしない */
  unknowable: string[];
}

/** 🪓 株式分割・併合の予定 (TDnet 開示から。meta/split_schedule) */
export interface SplitEvent {
  ticker: string;
  name: string;
  kind: "split" | "reverse";
  label: string;           // "1→2"
  ratio: number;
  exDate: string;          // 落ち日 (この日から株価が新株数ベース)
  lastCumDate: string | null;
  recordDate: string | null;
  daysAhead: number;       // 落ち日まで
  held: boolean;
  watched: boolean;        // tickers 引数 (保有+お気に入り) に含まれる
  pdf: string;
}

export interface EventHorizon {
  generatedAt: string;
  windowDays: number;
  macro: (MacroEvent & { reaction: ReactionStats | null; playbook: EventPlaybook | null })[];
  earnings: EarningsEvent[];
  splits: SplitEvent[];
  note: string;
}

/**
 * FRED のリリースID → 日本語名。ID はリリース一覧APIで実在を確認済み。
 *
 * ⚠ FOMC (id=101 "FOMC Press Release") は【意図的に外している】。
 *   会合日程ではなく日次データの配信フィードで、年363回の"リリース日"を返すため
 *   カレンダーとして使うと「毎日FOMC」という嘘になる (2026-08-04 実測で発覚)。
 *   FOMC/日銀の会合日程は FRED から取得できないので、検証可能な出所が
 *   見つかるまで載せない。推測で日付を書かないための判断。
 */
export const WATCHED_RELEASES: { id: number; label: string }[] = [
  { id: 10, label: "米CPI (消費者物価)" },
  { id: 50, label: "米雇用統計" },
  { id: 46, label: "米PPI (生産者物価)" },
  { id: 53, label: "米GDP" },
];

/**
 * 📖 イベントごとの「読み方プレイブック」 (2026-08-12 ユーザー要望)
 *
 * 「CPIだったらこれとこれを確認して読む。ただし予想しきれない部分は明記」。
 * 方針:
 *  - checkBefore は【発表前に確認できる事実】だけ (コンセンサス・織り込み・先行指標)。
 *  - ifHot/ifCool は方向条件付きの波及経路 — 「どちらが出るか」は予想しない。
 *  - unknowable を必ず書く。読めない部分を隠すと、このパネル全体の信用が死ぬ。
 *  - 金融政策の局面 (利上げ局面か利下げ局面か) は時期で変わるため書かない。
 *    「織り込みがタカ寄りに動くか、ハト寄りに動くか」という不変の形で書く。
 */
export const PLAYBOOKS: Record<number, EventPlaybook> = {
  10: { // 米CPI
    checkBefore: [
      "コンセンサス予想 (ヘッドライン/コアの前月比・前年比)。市場を動かすのは実績の絶対値ではなく【予想との差】",
      "FedWatch・予測市場で次回FOMCの織り込み。織り込みが偏っているほど、逆側のサプライズが大きく効く",
      "直前の関連指標の方向 (前月CPI・PPI・雇用統計) — 市場がどちらに身構えているか",
    ],
    ifHot: "インフレ上振れ → 金融引き締め観測↑ → 米金利↑・ナスダック↓・ドル高円安。恩恵: 銀行 (8306/8316 利ざや)・保険 (8725/8766 運用利回り)。打撃: 高PERグロース (9984/4751)・半導体 (8035/6857/285A 割引率+SOX連動)・不動産 (8801 借入コスト)。輸出の円安メリットは全体下落と相殺されがち",
    ifCool: "ほぼ逆回転: 金利↓でグロース・半導体に買い戻し、銀行・保険は小反落、円はやや円高で輸出に逆風",
    unknowable: [
      "実績が予想からどちらへどれだけズレるか — 変動のほぼすべてはここで決まり、これは読めない",
      "どこまで既に株価に織り込まれているか (本命どおりでも「出尽くし」で逆に動くことがある)",
      "当日の他材料 (決算・地政学) との合成",
    ],
  },
  50: { // 米雇用統計
    checkBefore: [
      "NFP (非農業部門雇用者数)・失業率・平均時給のコンセンサス。時給はインフレ指標としても読まれる",
      "先行指標の方向 (ADP雇用・新規失業保険申請件数)",
      "FedWatchの織り込み — 『強い雇用=悪材料』の局面か『強い雇用=好材料』の局面かは織り込みで決まる",
    ],
    ifHot: "雇用が強い → 引き締め長期化観測 → 金利↑円安。銀行・保険に追い風、グロースに逆風。ただし『良いニュースは悪いニュース』と読まれるかは局面次第",
    ifCool: "小幅ミスなら金利↓でグロース買い戻し。ただし【大幅ミスは2段階目がある】— 景気後退懸念に転化して銀行・輸出も含む全面安になりうる (2026-08-07 がこの型)",
    unknowable: [
      "『強すぎ/弱すぎ』の境界線がどこか — 市場の解釈レジームは事後にしか確定しない",
      "前月・前々月の改定値 — 本体より改定が効くことがある",
    ],
  },
  46: { // 米PPI
    checkBefore: [
      "コンセンサス予想と、同月のCPIが発表済みかどうか (CPIの後のPPIは反応が減衰する)",
      "PPIはCPIの川上。企業がコストを転嫁する前の圧力を示す",
    ],
    ifHot: "効き方はCPIと同方向 (金利↑・グロース↓・銀行保険↑) だが、単独では弱め。CPIと同方向に連続すると織り込みが強まる",
    ifCool: "インフレ圧力の緩和として素直に好感されやすい (CPI前ならCPIの下振れ期待に接続)",
    unknowable: [
      "川上→川下への転嫁ラグ (PPIの動きがいつCPIに現れるかは一定しない)",
      "そもそも単月のPPIで市場が動かないことも多い — 無反応も正常",
    ],
  },
  53: { // 米GDP
    checkBefore: [
      "速報値/改定値/確報値のどれか — 速報以外は反応が小さい",
      "コンセンサスと、アトランタ連銀 GDPNow の直前値 (公開されている実質的な事前予想)",
    ],
    ifHot: "景気の強さとして金利↑要因。ただし過去の数字 (バックワードルッキング) なので、雇用・CPIほどは動かないのが通例 — 下の実測反応幅がそれを示す",
    ifCool: "景気減速懸念。ただし在庫や純輸出の寄与で歪んだ『見かけのマイナス』もあり、中身 (個人消費) 次第で解釈が反転する",
    unknowable: [
      "在庫・純輸出の寄与のブレ — ヘッドラインと実勢が食い違うことが多い",
      "市場がどの内訳に注目するか",
    ],
  },
};

/**
 * 🏦 中央銀行の会合日程 (2026年) — 公式ページで検証済みの静的リスト
 *
 * FRED には会合日程が無い (FOMC Press Release は日次フィードで使えない)。
 * 「推測で日付を書かない」原則を守るため、公式ページを直接確認した日程だけを置く。
 * 年が変わったら同じ手順で更新する (verifiedAt と source を必ず更新)。
 *
 * 検証日: 2026-09-14
 *   日銀: https://www.boj.or.jp/mopo/mpmsche_minu/index.htm
 *   FOMC: https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm
 */
export interface CentralBankMeeting {
  bank: "BOJ" | "FOMC";
  name: string;
  start: string;   // YYYY-MM-DD
  end: string;     // 結果公表日 (現地)
}

export const CENTRAL_BANK_MEETINGS_2026: CentralBankMeeting[] = [
  { bank: "FOMC", name: "FOMC", start: "2026-01-27", end: "2026-01-28" },
  { bank: "BOJ",  name: "日銀 金融政策決定会合", start: "2026-01-22", end: "2026-01-23" },
  { bank: "FOMC", name: "FOMC", start: "2026-03-17", end: "2026-03-18" },
  { bank: "BOJ",  name: "日銀 金融政策決定会合", start: "2026-03-18", end: "2026-03-19" },
  { bank: "FOMC", name: "FOMC", start: "2026-04-28", end: "2026-04-29" },
  { bank: "BOJ",  name: "日銀 金融政策決定会合", start: "2026-04-27", end: "2026-04-28" },
  { bank: "FOMC", name: "FOMC", start: "2026-06-16", end: "2026-06-17" },
  { bank: "BOJ",  name: "日銀 金融政策決定会合", start: "2026-06-15", end: "2026-06-16" },
  { bank: "FOMC", name: "FOMC", start: "2026-07-28", end: "2026-07-29" },
  { bank: "BOJ",  name: "日銀 金融政策決定会合", start: "2026-07-30", end: "2026-07-31" },
  { bank: "FOMC", name: "FOMC", start: "2026-09-15", end: "2026-09-16" },
  { bank: "BOJ",  name: "日銀 金融政策決定会合", start: "2026-09-17", end: "2026-09-18" },
  { bank: "FOMC", name: "FOMC", start: "2026-10-27", end: "2026-10-28" },
  { bank: "BOJ",  name: "日銀 金融政策決定会合", start: "2026-10-29", end: "2026-10-30" },
  { bank: "FOMC", name: "FOMC", start: "2026-12-08", end: "2026-12-09" },
  { bank: "BOJ",  name: "日銀 金融政策決定会合", start: "2026-12-17", end: "2026-12-18" },
];
export const CENTRAL_BANK_VERIFIED_AT = "2026-09-14";

/** 会合の releaseId 代替 (FRED の ID と衝突しない負数) */
export const CENTRAL_BANK_RELEASE_ID: Record<CentralBankMeeting["bank"], number> = { FOMC: -1, BOJ: -2 };

export const CENTRAL_BANK_PLAYBOOKS: Record<CentralBankMeeting["bank"], EventPlaybook> = {
  FOMC: {
    checkBefore: [
      "FedWatch の織り込み (据え置き/25bp の確率)。会合結果そのものより【織り込みとの差】と声明・会見のトーンが動かす",
      "SEP (経済見通し) 回か — 四半期末の会合はドットチャートが出て金利パスの修正が効く",
      "直前の CPI・雇用統計の方向 (どちらに身構えているか)",
    ],
    ifHot: "タカ派 (据え置き長期化・引き締め示唆) → 米金利↑・ドル高円安・ナスダック↓。東京では銀行・保険に追い風、半導体・高PERグロースに逆風。円安で輸出は相殺されがち",
    ifCool: "ハト派 → 金利↓・円高方向。グロース・半導体に買い戻し、銀行・保険は小反落、輸出に円高の逆風",
    unknowable: [
      "会見の一言で方向が反転すること (声明と会見で市場の解釈が分かれた回は多い)",
      "結果が予想どおりでも『出尽くし』で逆に動くか",
      "日銀会合と同週の場合の合成 (為替の綱引き)",
    ],
  },
  BOJ: {
    checkBefore: [
      "利上げの織り込み (OIS/報道)。『今回か次回か』の観測が直前に大きく動く",
      "展望レポート回か (1・4・7・10月) — 物価見通しの修正が効く",
      "ドル円の水準と為替介入の警戒感 (会合結果と為替が同時に動く)",
    ],
    ifHot: "利上げ/タカ派 → 円高・金利↑。銀行 (8306/8316) ・保険 (8725/8750) に追い風、輸出 (7203/7269) と不動産に逆風。急な円高は輸出株の押し下げが先に出やすい",
    ifCool: "据え置き/ハト派 → 円安・金利↓。輸出に追い風、銀行は『織り込みの巻き戻し』で下げることがある",
    unknowable: [
      "総裁会見のニュアンス (声明文より会見で動く)",
      "結果公表の時刻が読めない (正午前後、昼休み中に出ることが多く、後場寄りにギャップが出る)",
      "同週の FOMC との合成、為替介入の有無",
    ],
  },
};

/**
 * 安全弁: 年30回を超える"リリース"は定期イベントではなく連続配信フィードとみなし除外する。
 * FOMC の件と同じ事故 (毎日イベントが立つ) を、リスト追加時に自動で防ぐ。
 */
export const MAX_RELEASES_PER_YEAR = 30;

export function looksLikeCalendarEvent(datesInWindow: number, windowDays: number): boolean {
  if (windowDays <= 0) return true;
  const perYear = (datesInWindow / windowDays) * 365;
  return perYear <= MAX_RELEASES_PER_YEAR;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const r2 = (v: number) => Math.round(v * 100) / 100;

/**
 * 過去の発表日リスト × 日経の日次変動 → 実測の反応分布。
 * 米国の発表は日本時間の翌営業日に効くため、発表日の「次の営業日」を見る。
 */
export function computeReaction(
  label: string,
  pastReleaseDates: string[],
  nikkeiByDate: Map<string, number>,
  tradingDays: string[],
): ReactionStats | null {
  const moves: number[] = [];
  for (const rd of pastReleaseDates) {
    // 発表日より後の最初の営業日
    const next = tradingDays.find((d) => d > rd);
    if (!next) continue;
    const v = nikkeiByDate.get(next);
    if (v != null && isFinite(v)) moves.push(v);
  }
  if (moves.length < 5) return null;
  const abs = moves.map(Math.abs);
  return {
    name: label,
    samples: moves.length,
    meanAbsMovePct: r2(mean(abs)),
    maxUpPct: r2(Math.max(...moves)),
    maxDownPct: r2(Math.min(...moves)),
    upRate: Math.round((moves.filter((v) => v > 0).length / moves.length) * 1000) / 10,
    note: `過去${moves.length}回の翌営業日、日経は平均 ±${r2(mean(abs))}% 動いた (最大 +${r2(Math.max(...moves))}% / ${r2(Math.min(...moves))}%、上昇 ${Math.round((moves.filter((v) => v > 0).length / moves.length) * 100)}%)`,
  };
}

/** 日付文字列の差 (日) */
export function daysBetween(from: string, to: string): number {
  return Math.round((new Date(to + "T00:00:00Z").getTime() - new Date(from + "T00:00:00Z").getTime()) / 86400000);
}

/**
 * 米国発表日 → 東京で効く日 = 発表日より後の最初の東証営業日。
 * 2026-10-02 修正: 以前は「翌暦日」で、金曜発表の雇用統計が土曜 (10/3) と表示されていた。
 * 実測の反応 (computeReaction) は元から「次の営業日」で測っているので、表示と計測が一致した。
 */
export function toJstImpactDate(releaseDate: string): string {
  return nextBusinessDay(releaseDate, 1);
}
