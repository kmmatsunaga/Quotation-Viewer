/**
 * 🗻 超長期ランキング v2 — 「時間の証拠」(合計50)
 *
 * v1 (財務の5因子) は「いまの体力」の健康診断で、長期にも短期にも使える一般の物差し。
 * 10年の物差しにしか測れないのは【良い数字を時間の中で維持してきた事実】。
 * ここでは Yahoo の10年分 (週足 + 配当・分割イベント) からそれを採点する。
 *
 * 配点 (ユーザー方針 2026-09-25: 配当史と危機耐久を重く、複利実績は軽く):
 *   上場年数  10 — 何十年、公開市場の審査に耐えてきたか (Yahoo の記録開始日で近似)
 *   配当の歴史 15 — 連続配当年数・減配ゼロか・配当の成長。配当は経営の「約束」の記録で嘘がつけない
 *   危機の耐久 15 — 10年最大ドローダウン・高値からの現在位置・2020年3月の下落が日経より浅かったか
 *   10年の複利 10 — 配当込み (調整後終値) の年率。過去実績は予測ではないが「壊れずに増やした」証拠
 *
 * 正直な注記:
 *   - 生存者バイアス: 10年前に良く見えて消えた会社はデータに残らない。この物差しの構造的な限界
 *   - 上場20年未満は「時間の証拠」が薄く自動的に不利。意図した設計 (10年預けるなら実績が薄いのは不利)
 *   - 配当は分割で1株あたりが変わるので、分割イベントで過去の配当を割って揃える
 */

export interface HistoryFacts {
  yearsOfData: number;          // 取れた年数 (最大10)
  ageYears: number | null;      // Yahoo 記録上の上場年数
  divYearsConsecutive: number;  // 直近から連続で配当があった年数 (直近年は進行中なので前年から数える)
  divCuts: number;              // 年間配当が前年比 −5% 超で減った回数
  divCagrPct: number | null;    // 年間配当の年率成長 (最初の完全年 → 最後の完全年)
  maxDrawdownPct: number | null; // 10年の最大ドローダウン (負の%)
  distFromHighPct: number | null; // 現在値の10年高値からの距離 (負の%)
  covid2020DDPct: number | null;  // 2020-02-14 → 2020-03-20 の下落率 (負の%)
  cagr10Pct: number | null;     // 調整後終値の年率 (配当込み)
}

export interface EvidenceGrades { age: number; dividends: number; crisis: number; compound: number }
export interface EvidenceResult { grades: EvidenceGrades; total: number; notes: string[]; facts: HistoryFacts }

const YF = { "User-Agent": "Mozilla/5.0" };
const N225_COVID_DD = -30; // 日経225 2020-02-14 → 03-19 おおよそ −30% (実測の目安。物差しの基準線)

interface Bar { t: number; adj: number }

/** Yahoo chart 10年 (週足) + 配当・分割イベント */
export async function fetchHistoryFacts(symbol: string): Promise<HistoryFacts | null> {
  try {
    const res = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=10y&interval=1wk&events=div,splits`,
      { headers: YF, cache: "no-store", signal: AbortSignal.timeout(20_000) },
    );
    if (!res.ok) return null;
    const j = await res.json();
    const r = j?.chart?.result?.[0];
    if (!r) return null;
    const ts: number[] = r.timestamp ?? [];
    const adjArr: (number | null)[] = r.indicators?.adjclose?.[0]?.adjclose ?? r.indicators?.quote?.[0]?.close ?? [];
    const closeArr: (number | null)[] = r.indicators?.quote?.[0]?.close ?? [];
    const bars: Bar[] = [];
    for (let i = 0; i < ts.length; i++) {
      const a = adjArr[i] ?? closeArr[i];
      if (typeof a === "number" && isFinite(a) && a > 0) bars.push({ t: ts[i], adj: a });
    }
    if (bars.length < 52) return null;

    const firstTrade: number | null = typeof r.meta?.firstTradeDate === "number" ? r.meta.firstTradeDate : null;
    const nowSec = Date.now() / 1000;
    const ageYears = firstTrade ? (nowSec - firstTrade) / (365.25 * 86400) : null;
    const yearsOfData = (bars[bars.length - 1].t - bars[0].t) / (365.25 * 86400);

    // ── 配当史 ──
    // Yahoo の chart events.dividends の amount は分割調整済み (2026-09-28 実測: トヨタ 1:5 分割を
    // こちらでも割ると配当成長が年率+35%と出て非現実的だった)。そのまま年ごとに合計する。
    const divs = Object.values((r.events?.dividends ?? {}) as Record<string, { date: number; amount: number }>);
    const byYear = new Map<number, number>();
    for (const d of divs) {
      const y = new Date(d.date * 1000).getUTCFullYear();
      byYear.set(y, (byYear.get(y) ?? 0) + d.amount);
    }
    const thisYear = new Date().getUTCFullYear();
    const firstYear = new Date(bars[0].t * 1000).getUTCFullYear();
    // 完全な年 = データ開始の翌年 〜 昨年
    const fullYears: number[] = [];
    for (let y = firstYear + 1; y <= thisYear - 1; y++) fullYears.push(y);
    let divYearsConsecutive = 0;
    for (let i = fullYears.length - 1; i >= 0; i--) {
      if ((byYear.get(fullYears[i]) ?? 0) > 0) divYearsConsecutive++; else break;
    }
    let divCuts = 0;
    for (let i = 1; i < fullYears.length; i++) {
      const prev = byYear.get(fullYears[i - 1]) ?? 0, cur = byYear.get(fullYears[i]) ?? 0;
      if (prev > 0 && cur < prev * 0.95) divCuts++;
    }
    let divCagrPct: number | null = null;
    if (fullYears.length >= 3) {
      const a = byYear.get(fullYears[0]) ?? 0, b = byYear.get(fullYears[fullYears.length - 1]) ?? 0;
      if (a > 0 && b > 0) divCagrPct = (Math.pow(b / a, 1 / (fullYears.length - 1)) - 1) * 100;
    }

    // ── 危機の耐久 ──
    let peak = -Infinity, maxDD = 0;
    for (const b of bars) { if (b.adj > peak) peak = b.adj; const dd = (b.adj / peak - 1) * 100; if (dd < maxDD) maxDD = dd; }
    const last = bars[bars.length - 1].adj;
    const hi = Math.max(...bars.map((b) => b.adj));
    const distFromHighPct = (last / hi - 1) * 100;
    const covidStart = Date.UTC(2020, 1, 14) / 1000, covidEnd = Date.UTC(2020, 2, 20) / 1000;
    const before = [...bars].reverse().find((b) => b.t <= covidStart);
    const bottom = bars.filter((b) => b.t >= covidStart && b.t <= covidEnd).reduce<Bar | null>((m, b) => (m == null || b.adj < m.adj ? b : m), null);
    const covid2020DDPct = before && bottom ? (bottom.adj / before.adj - 1) * 100 : null;

    // ── 10年の複利 ──
    const cagr10Pct = yearsOfData >= 5 ? (Math.pow(last / bars[0].adj, 1 / yearsOfData) - 1) * 100 : null;

    return {
      yearsOfData: Math.round(yearsOfData * 10) / 10,
      ageYears: ageYears == null ? null : Math.round(ageYears * 10) / 10,
      divYearsConsecutive, divCuts,
      divCagrPct: divCagrPct == null ? null : Math.round(divCagrPct * 10) / 10,
      maxDrawdownPct: Math.round(maxDD * 10) / 10,
      distFromHighPct: Math.round(distFromHighPct * 10) / 10,
      covid2020DDPct: covid2020DDPct == null ? null : Math.round(covid2020DDPct * 10) / 10,
      cagr10Pct: cagr10Pct == null ? null : Math.round(cagr10Pct * 10) / 10,
    };
  } catch {
    return null;
  }
}

export function scoreEvidence(h: HistoryFacts | null): EvidenceResult {
  const notes: string[] = [];
  if (!h) {
    return { grades: { age: 0, dividends: 0, crisis: 0, compound: 0 }, total: 0, notes: ["10年の価格履歴が取れず、時間の証拠は0点"], facts: { yearsOfData: 0, ageYears: null, divYearsConsecutive: 0, divCuts: 0, divCagrPct: null, maxDrawdownPct: null, distFromHighPct: null, covid2020DDPct: null, cagr10Pct: null } };
  }

  // 上場年数 /10
  // ⚠ Yahoo の記録開始日で近似。日本株は 2000年前後から記録が始まる銘柄が多く (トヨタ 27年、
  //   実際は1949年上場)、30年基準だと米国株にだけ満点が付く偏りが出るため 25年で満点にする。
  let age = 0;
  if (h.ageYears != null) {
    if (h.ageYears >= 25) { age = 10; notes.push(`上場${Math.floor(h.ageYears)}年以上 (Yahoo記録) — 複数の景気循環を経験`); }
    else if (h.ageYears >= 15) age = 7;
    else if (h.ageYears >= 10) age = 5;
    else if (h.ageYears >= 5) { age = 2; notes.push(`上場${Math.floor(h.ageYears)}年 — 時間の証拠が薄い`); }
    else notes.push(`上場${h.ageYears.toFixed(1)}年 — 10年の物差しでは測れない`);
  } else age = 3;

  // 配当の歴史 /15
  let dividends = 0;
  if (h.divYearsConsecutive >= 9) dividends += 6;
  else if (h.divYearsConsecutive >= 5) dividends += 4;
  else if (h.divYearsConsecutive >= 1) dividends += 2;
  else notes.push("直近の完全年に配当なし");
  if (h.divYearsConsecutive > 0) {
    if (h.divCuts === 0) { dividends += 5; notes.push(`${h.divYearsConsecutive}年連続配当・減配ゼロ`); }
    else if (h.divCuts === 1) { dividends += 3; notes.push("この10年で減配1回"); }
    else notes.push(`この10年で減配${h.divCuts}回`);
    if (h.divCagrPct != null) {
      if (h.divCagrPct >= 5) { dividends += 4; notes.push(`配当は年率+${h.divCagrPct.toFixed(0)}%で成長`); }
      else if (h.divCagrPct >= 0) dividends += 2;
    }
  }
  dividends = Math.min(15, dividends);

  // 危機の耐久 /15
  let crisis = 0;
  if (h.maxDrawdownPct != null) {
    if (h.maxDrawdownPct >= -30) { crisis += 8; notes.push(`10年最大下落${h.maxDrawdownPct.toFixed(0)}% — 浅い`); }
    else if (h.maxDrawdownPct >= -45) crisis += 5;
    else if (h.maxDrawdownPct >= -60) crisis += 2;
    else notes.push(`10年最大下落${h.maxDrawdownPct.toFixed(0)}% — 半値以下を経験`);
  }
  if (h.distFromHighPct != null) {
    if (h.distFromHighPct >= -10) crisis += 4;
    else if (h.distFromHighPct >= -25) crisis += 2;
    else notes.push(`10年高値から${h.distFromHighPct.toFixed(0)}% — 回復していない`);
  }
  if (h.covid2020DDPct != null) {
    if (h.covid2020DDPct > N225_COVID_DD) { crisis += 3; }
    else notes.push(`2020年3月は${h.covid2020DDPct.toFixed(0)}%で日経(約−30%)より深く売られた`);
  }
  crisis = Math.min(15, crisis);

  // 10年の複利 /10
  let compound = 0;
  if (h.cagr10Pct != null) {
    if (h.cagr10Pct >= 8) { compound = 10; notes.push(`配当込み年率+${h.cagr10Pct.toFixed(1)}% (${h.yearsOfData}年)`); }
    else if (h.cagr10Pct >= 4) compound = 7;
    else if (h.cagr10Pct >= 0) compound = 4;
    else { compound = 1; notes.push(`配当込みでも年率${h.cagr10Pct.toFixed(1)}% — 10年で減らしている`); }
  }

  return { grades: { age, dividends, crisis, compound }, total: age + dividends + crisis + compound, notes: notes.slice(0, 4), facts: h };
}
