import { ORPCError } from "@orpc/server";
import PQueue from "p-queue";

const tooMany = () => new ORPCError("TOO_MANY_REQUESTS", { message: "Please retry shortly" });

/**
 * Bounds concurrent password hashing. At most `concurrency` run at once and up to `maxQueue` wait
 * for a slot; past that, or once a job has waited `maxWaitMs`, the caller is rejected with 429 so a
 * flood sheds load instead of piling unbounded latency onto everyone. A caller's `signal` (the
 * request's) drops its job when the client disconnects. Only a still-waiting job is dropped; a
 * running argon2 hash finishes, since it completes well within the budget. `concurrency` is bounded
 * by memory, not cores: each argon2 hash holds 64 MiB against the pod's memory limit.
 */
export function hashingGate(concurrency: number, maxQueue: number, maxWaitMs: number) {
  const queue = new PQueue({ concurrency });
  // Running plus waiting; p-queue has no "reject when full", so cap admissions here.
  let admitted = 0;
  return function run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (admitted >= concurrency + maxQueue) return Promise.reject(tooMany());
    admitted++;
    const controller = new AbortController();
    let started = false;
    let overBudget = false;
    const timeout = AbortSignal.timeout(maxWaitMs);
    timeout.addEventListener(
      "abort",
      () => {
        if (!started) {
          overBudget = true;
          controller.abort();
        }
      },
      { once: true },
    );
    signal?.addEventListener(
      "abort",
      () => {
        if (!started) controller.abort(signal.reason);
      },
      { once: true },
    );
    return (
      queue.add(
        () => {
          started = true;
          return work();
        },
        { signal: controller.signal },
      ) as Promise<T>
    )
      .catch((error: unknown) => {
        if (overBudget) throw tooMany();
        throw error;
      })
      .finally(() => {
        admitted--;
      }) as Promise<T>;
  };
}
