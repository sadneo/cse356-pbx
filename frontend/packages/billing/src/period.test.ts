import { describe, expect, it } from 'vitest';
import { pastDueAt, periodContaining, prorateCents, weekdayInZone } from './period';

describe('periodContaining', () => {
  it('aligns a Wednesday signup in New York to Wednesday midnights', () => {
    // 2026-01-07 is a Wednesday. 15:00 UTC is 10:00 in New York.
    const now = new Date('2026-01-07T17:00:00Z');
    expect(weekdayInZone(now, 'America/New_York')).toBe(3);
    const window = periodContaining(now, 'America/New_York', 3);
    expect(window.startsAt.toISOString()).toBe('2026-01-07T05:00:00.000Z');
    expect(window.endsAt.toISOString()).toBe('2026-01-14T05:00:00.000Z');
  });

  it('looks back to the previous signup weekday', () => {
    // Friday 9 Jan 2026, still in the Wednesday-starting week.
    const now = new Date('2026-01-09T17:00:00Z');
    const window = periodContaining(now, 'America/New_York', 3);
    expect(window.startsAt.toISOString()).toBe('2026-01-07T05:00:00.000Z');
  });

  it('uses UTC midnight when the zone is UTC', () => {
    const now = new Date('2026-01-10T12:00:00Z');
    const window = periodContaining(now, 'UTC', 6);
    expect(window.startsAt.toISOString()).toBe('2026-01-10T00:00:00.000Z');
    expect(window.endsAt.toISOString()).toBe('2026-01-17T00:00:00.000Z');
  });
});

describe('prorateCents', () => {
  it('charges the remaining fraction of the period', () => {
    const start = new Date('2026-01-07T00:00:00Z');
    const end = new Date('2026-01-14T00:00:00Z');
    const mid = new Date('2026-01-10T12:00:00Z');
    expect(prorateCents(700, start, start, end)).toBe(700);
    expect(prorateCents(700, mid, start, end)).toBe(350);
    expect(prorateCents(700, end, start, end)).toBe(0);
  });
});

describe('pastDueAt', () => {
  it('is 24 hours after the period ends', () => {
    expect(pastDueAt(new Date('2026-01-14T05:00:00Z')).toISOString()).toBe(
      '2026-01-15T05:00:00.000Z',
    );
  });
});
