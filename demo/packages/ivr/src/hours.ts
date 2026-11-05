import { timeToMinutes } from './flow';
import type { HoursNode, WeekDay } from './nodes';

const WEEKDAY_BY_SHORT_NAME: Record<string, WeekDay> = {
  Mon: 'mon',
  Tue: 'tue',
  Wed: 'wed',
  Thu: 'thu',
  Fri: 'fri',
  Sat: 'sat',
  Sun: 'sun',
};

/** Returns the weekday and minutes since midnight of `now` in the given IANA time zone. */
export function localClock(now: Date, timeZone: string): { day: WeekDay; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);

  const lookup = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
  const day = WEEKDAY_BY_SHORT_NAME[lookup('weekday')];
  if (!day) throw new Error(`Cannot determine weekday for time zone ${timeZone}`);

  // Some runtimes render midnight as "24"; normalize it.
  const hours = Number(lookup('hour')) % 24;
  return { day, minutes: hours * 60 + Number(lookup('minute')) };
}

/** True when `now` falls inside any opening window of the node (open inclusive, close exclusive). */
export function isOpenAt(node: Pick<HoursNode, 'timezone' | 'windows'>, now: Date): boolean {
  const clock = localClock(now, node.timezone);
  return node.windows.some(
    (window) =>
      window.days.includes(clock.day) &&
      clock.minutes >= timeToMinutes(window.open) &&
      clock.minutes < timeToMinutes(window.close),
  );
}
