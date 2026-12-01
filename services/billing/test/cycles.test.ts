import { fc, test } from "@fast-check/vitest";
import { expect } from "vitest";
import { nextRetry } from "../src/cycles.ts";

const hour = 3_600_000;
const created = new Date("2026-11-11T05:00:00Z");
// Hours after the invoice at which failed renewals retry: 1h, then 3h, 12h, 24h, 72h, 168h later,
// and once more at the two-week cutoff.
const schedule = [1, 4, 16, 40, 112, 280, 336];

test.prop([fc.integer({ min: 0, max: 400 * hour })])(
  "failed renewals retry at the next scheduled point and stop after two weeks",
  (elapsed) => {
    const next = nextRetry(created, created.getTime() + elapsed);
    const expected = schedule.find((at) => at * hour > elapsed);
    expect(next && (next.getTime() - created.getTime()) / hour).toBe(expected ?? null);
  },
);
