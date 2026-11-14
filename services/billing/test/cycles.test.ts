import { expect, test } from "vitest";
import { nextRetry } from "../src/cycles.ts";

const hour = 3_600_000;
const created = new Date("2026-11-11T05:00:00Z");
const after = (hours: number) => created.getTime() + hours * hour;
const retryAfter = (hours: number) => {
  const next = nextRetry(created, after(hours));
  return next && (next.getTime() - created.getTime()) / hour;
};

test("failed renewals retry at 1h, 4h, 16h, 40h, 112h and 280h, then once at two weeks", () => {
  expect([0, 1, 4, 16, 40, 112, 280].map((at) => retryAfter(at))).toEqual([
    1, 4, 16, 40, 112, 280, 336,
  ]);
  expect(retryAfter(0.5)).toBe(1);
  expect(retryAfter(200)).toBe(280);
});

test("renewals stop retrying automatically after two weeks", () => {
  expect(retryAfter(336)).toBeNull();
  expect(retryAfter(1000)).toBeNull();
});
