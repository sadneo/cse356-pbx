import { ORPCError } from "@orpc/server";
import PQueue from "p-queue";

/**
 * Bounds concurrent password hashing. At most `concurrency` run at once and up to `maxQueue` wait
 * for a slot; past that a caller is rejected with 429 so a flood sheds load instead of piling
 * unbounded latency onto everyone. `concurrency` is bounded by memory, not cores: each argon2 hash
 * holds 64 MiB against the pod's memory limit, so the caller derives a small fixed number.
 */
export function hashingGate(concurrency: number, maxQueue: number) {
  const queue = new PQueue({ concurrency });
  // Running plus waiting; p-queue has no "reject when full", so cap admissions here.
  let admitted = 0;
  return function run<T>(work: () => Promise<T>): Promise<T> {
    if (admitted >= concurrency + maxQueue)
      return Promise.reject(new ORPCError("TOO_MANY_REQUESTS", { message: "Please retry shortly" }));
    admitted++;
    return (queue.add(work) as Promise<T>).finally(() => {
      admitted--;
    });
  };
}
