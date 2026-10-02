/**
 * 東証の営業日カレンダー (土日 + 祝日・年末年始)。
 * 分割の落ち日 (split-schedule) と、米指標が東京で効く日 (event-horizon) が共有する。
 * 翌年分の祝日は毎年末に足すこと。
 */

const JPX_HOLIDAYS = new Set<string>([
  "2026-01-01", "2026-01-02", "2026-01-12", "2026-02-11", "2026-02-23", "2026-03-20", "2026-04-29",
  "2026-05-04", "2026-05-05", "2026-05-06", "2026-07-20", "2026-08-11", "2026-09-21", "2026-09-22", "2026-09-23",
  "2026-10-12", "2026-11-03", "2026-11-23", "2026-12-31",
  "2027-01-01", "2027-01-11", "2027-02-11", "2027-02-23", "2027-03-22", "2027-04-29",
  "2027-05-03", "2027-05-04", "2027-05-05", "2027-07-19", "2027-08-11", "2027-09-20", "2027-09-23",
  "2027-10-11", "2027-11-03", "2027-11-23", "2027-12-31",
]);

export function isJpxBusinessDay(ymd: string): boolean {
  const wd = new Date(`${ymd}T00:00:00Z`).getUTCDay();
  if (wd === 0 || wd === 6) return false;
  return !JPX_HOLIDAYS.has(ymd);
}

function shift(ymd: string, step: 1 | -1, n: number): string {
  let d = new Date(`${ymd}T00:00:00Z`);
  let left = n;
  while (left > 0) {
    d = new Date(d.getTime() + step * 86400000);
    if (isJpxBusinessDay(d.toISOString().slice(0, 10))) left--;
  }
  return d.toISOString().slice(0, 10);
}

/** ymd より前の n 営業日目 */
export const prevBusinessDay = (ymd: string, n = 1) => shift(ymd, -1, n);
/** ymd より後の n 営業日目 */
export const nextBusinessDay = (ymd: string, n = 1) => shift(ymd, 1, n);
