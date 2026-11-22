import { expect, test } from "vitest";
import { hashingGate } from "../src/gate.ts";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
// Large enough that the wait budget never fires in tests that exercise other behavior.
const patient = 10_000;

test("runs up to the concurrency limit at once and queues the rest", async () => {
  const run = hashingGate(2, 10, patient);
  const gates = [deferred(), deferred(), deferred()];
  const started: number[] = [];
  const done = gates.map((gate, index) =>
    run(async () => {
      started.push(index);
      await gate.promise;
    }),
  );
  await tick();
  expect(started).toEqual([0, 1]); // third waits for a slot
  gates[0]!.resolve();
  await tick();
  expect(started).toEqual([0, 1, 2]); // freed slot handed to the waiter
  gates[1]!.resolve();
  gates[2]!.resolve();
  await Promise.all(done);
});

test("rejects with 429 once the queue is full", async () => {
  const run = hashingGate(1, 1, patient);
  const busy = deferred();
  const active = run(() => busy.promise); // holds the only slot
  const queued = run(() => Promise.resolve("queued")); // fills the queue
  await expect(run(() => Promise.resolve("shed"))).rejects.toMatchObject({
    code: "TOO_MANY_REQUESTS",
  });
  busy.resolve();
  await active;
  expect(await queued).toBe("queued");
});

test("a failing job frees its slot", async () => {
  const run = hashingGate(1, 10, patient);
  await expect(run(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
  expect(await run(() => Promise.resolve("ok"))).toBe("ok");
});

test("a queued job drops when its caller aborts, freeing the slot", async () => {
  const run = hashingGate(1, 10, patient);
  const busy = deferred();
  const active = run(() => busy.promise); // holds the only slot
  const controller = new AbortController();
  const ran = { did: false };
  const queued = run(() => {
    ran.did = true;
    return Promise.resolve("queued");
  }, controller.signal);
  controller.abort();
  await expect(queued).rejects.toThrow();
  busy.resolve();
  await active;
  expect(ran.did).toBe(false); // the aborted job never ran
  expect(await run(() => Promise.resolve("ok"))).toBe("ok"); // its slot was freed
});

test("a job that waits past the budget sheds with 429", async () => {
  const run = hashingGate(1, 10, 20);
  const busy = deferred();
  const active = run(() => busy.promise); // holds the only slot past the budget
  await expect(run(() => Promise.resolve("late"))).rejects.toMatchObject({
    code: "TOO_MANY_REQUESTS",
  });
  busy.resolve();
  await active;
});

test("a caller that already aborted never runs", async () => {
  const run = hashingGate(1, 10, patient);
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
