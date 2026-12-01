import { fc, test } from "@fast-check/vitest";
import { ORPCError } from "@orpc/server";
import { expect } from "vitest";
import { gate } from "../src/gate.ts";

const tooMany = () => new ORPCError("TOO_MANY_REQUESTS");

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

// A wait budget that never fires.
const patient = 10_000;

const job = fc.record({ fails: fc.boolean(), aborts: fc.boolean() });

test.prop([
  fc.scheduler(),
  fc.integer({ min: 1, max: 3 }),
  fc.nat(3),
  fc.array(job, { minLength: 1, maxLength: 8 }),
])(
  "runs up to the limit in order, sheds past the queue, drops aborted waiters, and frees every slot",
  async (s, concurrency, maxQueue, jobs) => {
    const run = gate(concurrency, maxQueue, patient, tooMany);
    let running = 0,
      peak = 0;
    const started: number[] = [];
    const outcomes = jobs.map(({ fails, aborts }, index) => {
      const controller = new AbortController();
      if (aborts)
        void s.schedule(Promise.resolve()).then(() => controller.abort(new Error("aborted")));
      return run(async () => {
        started.push(index);
        peak = Math.max(peak, ++running);
        try {
          await s.schedule(Promise.resolve());
          if (fails) throw new Error("failed");
          return "done";
        } finally {
          running--;
        }
      }, controller.signal).catch((error: Error) =>
        error instanceof ORPCError ? error.code : error.message,
      );
    });
    const settled = await s.waitFor(Promise.all(outcomes));
    expect(peak).toBeLessThanOrEqual(concurrency);
    expect(started).toEqual(started.toSorted((a, b) => a - b));
    expect(settled).toEqual(
      jobs.map(({ fails }, index) =>
        index >= concurrency + maxQueue
          ? "TOO_MANY_REQUESTS"
          : !started.includes(index)
            ? "aborted"
            : fails
              ? "failed"
              : "done",
      ),
    );
    expect(await run(() => Promise.resolve("ok"))).toBe("ok");
  },
);

test("a job that waits past the budget sheds", async () => {
  const run = gate(1, 10, 20, tooMany);
  const busy = deferred();
  const active = run(() => busy.promise); // holds the only slot past the budget
  await expect(run(() => Promise.resolve("late"))).rejects.toMatchObject({
    code: "TOO_MANY_REQUESTS",
  });
  busy.resolve();
  await active;
});

test("a caller that already aborted never runs", async () => {
  const run = gate(1, 10, patient, tooMany);
  const ran = { did: false };
  const aborted = AbortSignal.abort();
  await expect(
    run(() => {
      ran.did = true;
      return Promise.resolve("late");
    }, aborted),
  ).rejects.toThrow();
  expect(ran.did).toBe(false);
});
