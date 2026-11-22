import { expect, test } from "vitest";
import { hashingGate } from "../src/gate.ts";

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("runs up to the concurrency limit at once and queues the rest", async () => {
  const run = hashingGate(2, 10);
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
  const run = hashingGate(1, 1);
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
  const run = hashingGate(1, 10);
  await expect(run(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
  expect(await run(() => Promise.resolve("ok"))).toBe("ok");
});
