/**
 * Telco 30/6 increment on answered seconds: the first 30 seconds are billed in full, then
 * every extra 6 seconds. Unanswered time is free.
 */
export function billableSeconds(answeredSec: number): number {
  const seconds = Math.floor(answeredSec);
  if (seconds <= 0) return 0;
  if (seconds <= 30) return 30;
  return Math.ceil(seconds / 6) * 6;
}

/** Turns billable seconds into whole cents at a per-minute rate, rounding up to a cent. */
export function centsForSeconds(billableSec: number, centsPerMinute: number): number {
  if (billableSec <= 0 || centsPerMinute <= 0) return 0;
  return Math.ceil((billableSec * centsPerMinute) / 60);
}
