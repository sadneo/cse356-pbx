import { ORPCError } from "@orpc/server";

/**
 * Bounds concurrent password hashing. At most `concurrency` run at once and up to `maxQueue` wait
 * for a slot; past that a caller is rejected with 429 so a flood sheds load instead of piling
 * unbounded latency onto everyone. `concurrency` is bounded by memory, not cores: each argon2 hash
 * holds 64 MiB against the pod's memory limit, so the caller derives a small fixed number.
 */
export function hashingGate(concurrency: number, maxQueue: number) {
  let active = 0;
  const waiters: (() => void)[] = [];
  return async function run<T>(work: () => Promise<T>): Promise<T> {
    if (active >= concurrency) {
      if (waiters.length >= maxQueue)
        throw new ORPCError("TOO_MANY_REQUESTS", { message: "Please retry shortly" });
      await new Promise<void>((resolve) => waiters.push(resolve));
    } else {
      active++;
    }
    try {
      return await work();
    } finally {
      // Hand the slot to the next waiter, or give it back; never both.
      const next = waiters.shift();
      if (next) next();
      else active--;
    }
  };
}
