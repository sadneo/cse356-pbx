import { describe, expect, it } from "vitest";
import { isOpenAt, localClock } from "./hours";

const nyWeekdays = {
  timezone: "America/New_York",
  windows: [
    { days: ["mon", "tue", "wed", "thu", "fri"] as const, open: "09:00", close: "17:00" },
  ].map((window) => ({ ...window, days: [...window.days] })),
};

describe("localClock", () => {
  it("converts UTC to the tenant time zone", () => {
    // 2026-01-05 is a Monday. 14:30 UTC is 09:30 in New York (EST, UTC-5).
    const clock = localClock(new Date("2026-01-05T14:30:00Z"), "America/New_York");
    expect(clock).toEqual({ day: "mon", minutes: 9 * 60 + 30 });
  });

  it("rolls over to the previous day for time zones behind UTC", () => {
    // 03:00 UTC on Tuesday is still Monday evening in Los Angeles.
    const clock = localClock(new Date("2026-01-06T03:00:00Z"), "America/Los_Angeles");
    expect(clock.day).toBe("mon");
    expect(clock.minutes).toBe(19 * 60);
  });

  it("handles midnight without reporting hour 24", () => {
    const clock = localClock(new Date("2026-01-06T05:00:00Z"), "America/New_York");
    expect(clock).toEqual({ day: "tue", minutes: 0 });
  });
});

describe("isOpenAt", () => {
  it("is open inside a window and closed outside of it", () => {
    expect(isOpenAt(nyWeekdays, new Date("2026-01-05T14:30:00Z"))).toBe(true); // Mon 09:30
    expect(isOpenAt(nyWeekdays, new Date("2026-01-05T13:59:00Z"))).toBe(false); // Mon 08:59
    expect(isOpenAt(nyWeekdays, new Date("2026-01-05T22:00:00Z"))).toBe(false); // Mon 17:00 (close is exclusive)
  });

  it("is closed on days without a window", () => {
    expect(isOpenAt(nyWeekdays, new Date("2026-01-10T17:00:00Z"))).toBe(false); // Saturday noon
  });

  it("supports a 24:00 closing time", () => {
    const lateNight = {
      timezone: "UTC",
      windows: [{ days: ["fri" as const], open: "18:00", close: "24:00" }],
    };
    expect(isOpenAt(lateNight, new Date("2026-01-09T23:59:00Z"))).toBe(true);
    expect(isOpenAt(lateNight, new Date("2026-01-10T00:00:00Z"))).toBe(false);
  });
});
