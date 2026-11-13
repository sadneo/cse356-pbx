import type { Sql } from "@pbx/runtime/database";

export type BillingScan = "policy" | "cycles" | "usage" | "onboarding";

export function scanRunner(sql: Sql) {
  const running = new Set<BillingScan>();
  return async (name: BillingScan, work: () => Promise<void>) => {
    // Session locks are reentrant, so overlapping ticks in this process must also be skipped.
    if (running.has(name)) return;
    running.add(name);
    const key = `pbx:billing:scan:${name}`;
    let acquired = false;
    let connection: Awaited<ReturnType<Sql["reserve"]>> | undefined;
    try {
      connection = await sql.reserve();
      const [lock] = await connection`SELECT pg_try_advisory_lock(hashtext(${key})) AS acquired`;
      acquired = lock?.acquired === true;
      if (acquired) await work();
    } finally {
      try {
        if (acquired && connection) await connection`SELECT pg_advisory_unlock(hashtext(${key}))`;
      } finally {
        running.delete(name);
        connection?.release();
      }
    }
  };
}
