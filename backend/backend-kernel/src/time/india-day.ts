/**
 * REV-7: the factory works in India. A date written on a goods receipt, a pack label, a dispatch or a
 * document is the day in India, never the UTC day.
 *
 * `new Date().toISOString().slice(0, 10)` is the UTC day, which is India's day before only until 05:30.
 * The night shift receives and packs between 00:00 and 05:30, and everything it did landed a day behind:
 * a GRN dated yesterday (so payment terms counted from the wrong day), a pack label saying "Packed"
 * yesterday, a dispatch and its invoice dated before the goods left. Postgres `current_date` and
 * `timestamptz::date` have the same fault whenever the server's time zone is UTC.
 *
 * India keeps no daylight saving, so the day is the UTC instant moved by 5 h 30 min: pure arithmetic, no
 * time-zone database. The clock is a parameter so a test can stand at 01:30 in India.
 */
export const INDIA_OFFSET_MINUTES = 330;

/** YYYY-MM-DD, the day in India at `at` (default now). */
export function indiaDay(at: Date = new Date()): string {
  return new Date(at.getTime() + INDIA_OFFSET_MINUTES * 60_000).toISOString().slice(0, 10);
}

/** YYYY-MM, the month in India at `at` (default now). */
export function indiaMonth(at: Date = new Date()): string {
  return indiaDay(at).slice(0, 7);
}
