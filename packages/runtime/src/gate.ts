import PQueue from "p-queue";

/**
 * Runs work with at most `concurrency` jobs at once and `maxQueue` waiting. A waiting job is
 * rejected with `shed()` when the queue is full or after `maxWaitMs`, and dropped if `signal`
 * aborts. A running job is never aborted: p-queue would free its slot while the work keeps holding
 * its resources.
 */
export function gate(concurrency: number, maxQueue: number, maxWaitMs: number, shed: () => Error) {
  const queue = new PQueue({ concurrency });
  // Running plus waiting; p-queue has no queue limit of its own.
  let admitted = 0;
  return function run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (admitted >= concurrency + maxQueue) return Promise.reject(shed());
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
        if (overBudget) throw shed();
        throw error;
      })
      .finally(() => {
        admitted--;
      }) as Promise<T>;
  };
}
