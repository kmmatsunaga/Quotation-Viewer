/**
 * 定時実行の入口 (/api/cron/dispatch) が使う cron 式の照合 (2026-11-13、Cloud Run 移行)。
 * Route ファイルは GET 以外を export できないので、純関数はここに置く。
 */
export interface CronEntry { path: string; schedule: string }

function fieldMatch(expr: string, value: number, min: number, max: number): boolean {
  for (const part of expr.split(",")) {
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart ? Number(stepPart) : 1;
    let lo = min, hi = max;
    if (rangePart !== "*") {
      const [a, b] = rangePart.split("-").map(Number);
      lo = a; hi = b ?? a;
      if (!stepPart && b === undefined) { if (value === a) return true; continue; }
    }
    if (value >= lo && value <= hi && (value - lo) % step === 0) return true;
  }
  return false;
}

/** 5 フィールド cron (分 時 日 月 曜日、UTC) が d に一致するか */
export function cronMatches(schedule: string, d: Date): boolean {
  const [mi, h, dom, mon, dow] = schedule.trim().split(/\s+/);
  return (
    fieldMatch(mi, d.getUTCMinutes(), 0, 59) &&
    fieldMatch(h, d.getUTCHours(), 0, 23) &&
    fieldMatch(dom, d.getUTCDate(), 1, 31) &&
    fieldMatch(mon, d.getUTCMonth() + 1, 1, 12) &&
    fieldMatch(dow, d.getUTCDay(), 0, 6)
  );
}

/** [end−windowMin, end) の分ごとに該当する cron を集める (同じ path は 1 回) */
export function dueCrons(entries: CronEntry[], end: Date, windowMin = 5): CronEntry[] {
  const seen = new Set<string>();
  const out: CronEntry[] = [];
  const endMin = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate(), end.getUTCHours(), end.getUTCMinutes()));
  for (let k = windowMin; k >= 1; k--) {
    const d = new Date(endMin.getTime() - k * 60_000);
    for (const e of entries) {
      if (!seen.has(e.path) && cronMatches(e.schedule, d)) { seen.add(e.path); out.push(e); }
    }
  }
  return out;
}
