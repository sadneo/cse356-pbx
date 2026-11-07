const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export interface PeriodWindow {
  startsAt: Date;
  endsAt: Date;
}

function zoneParts(
  date: Date,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour') % 24,
    minute: read('minute'),
    second: read('second'),
  };
}

/** Milliseconds to add to UTC to obtain the wall clock in `timeZone` treated as UTC. */
function zoneOffsetMs(date: Date, timeZone: string): number {
  const wall = zoneParts(date, timeZone);
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  return asUtc - date.getTime();
}

function ymdInZone(date: Date, timeZone: string): { year: number; month: number; day: number } {
  const wall = zoneParts(date, timeZone);
  return { year: wall.year, month: wall.month, day: wall.day };
}

/** Instant when `timeZone` shows 00:00:00 on the calendar day of `date`. */
export function startOfDayInZone(date: Date, timeZone: string): Date {
  const { year, month, day } = ymdInZone(date, timeZone);
  return midnightOn(year, month, day, timeZone);
}

function midnightOn(year: number, month: number, day: number, timeZone: string): Date {
  const utcGuess = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
  let instant = new Date(utcGuess.getTime() - zoneOffsetMs(utcGuess, timeZone));
  instant = new Date(Date.UTC(year, month - 1, day, 0, 0, 0) - zoneOffsetMs(instant, timeZone));
  return instant;
}

function addCalendarDays(
  year: number,
  month: number,
  day: number,
  days: number,
): { year: number; month: number; day: number } {
  const utc = new Date(Date.UTC(year, month - 1, day + days));
  return { year: utc.getUTCFullYear(), month: utc.getUTCMonth() + 1, day: utc.getUTCDate() };
}

/** 0 = Sunday … 6 = Saturday, in the account time zone. */
export function weekdayInZone(date: Date, timeZone: string): number {
  const name = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(date);
  const index = WEEKDAYS.indexOf(name as (typeof WEEKDAYS)[number]);
  return index === -1 ? 0 : index;
}

/**
 * The 7-day window that contains `now`, starting at midnight on the signup weekday in
 * `timeZone`. `signupWeekday` is 0–6 (Sunday–Saturday).
 */
export function periodContaining(now: Date, timeZone: string, signupWeekday: number): PeriodWindow {
  const today = startOfDayInZone(now, timeZone);
  const todayWeekday = weekdayInZone(today, timeZone);
  const daysBack = (todayWeekday - signupWeekday + 7) % 7;
  const startYmd = ymdInZone(today, timeZone);
  const start = addCalendarDays(startYmd.year, startYmd.month, startYmd.day, -daysBack);
  const end = addCalendarDays(start.year, start.month, start.day, 7);
  return {
    startsAt: midnightOn(start.year, start.month, start.day, timeZone),
    endsAt: midnightOn(end.year, end.month, end.day, timeZone),
  };
}

/** Linear share of `fullCents` for `[from, periodEnd)` inside `[periodStart, periodEnd)`. */
export function prorateCents(
  fullCents: number,
  from: Date,
  periodStart: Date,
  periodEnd: Date,
): number {
  const total = periodEnd.getTime() - periodStart.getTime();
  if (total <= 0 || fullCents <= 0) return 0;
  const remaining = Math.min(total, Math.max(0, periodEnd.getTime() - from.getTime()));
  return Math.round((fullCents * remaining) / total);
}

/** 24 hours after the period ends, unpaid invoices become past due. */
export function pastDueAt(periodEndsAt: Date): Date {
  return new Date(periodEndsAt.getTime() + 24 * 60 * 60 * 1000);
}
