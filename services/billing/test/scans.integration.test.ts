import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import postgres from "postgres";
import { scanRunner } from "../src/scans.ts";

let pg: StartedPostgreSqlContainer;
let first: ReturnType<typeof postgres>;
let second: typeof first;

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18-alpine").start();
});
beforeEach(async () => {
  first = postgres(pg.getConnectionUri(), { max: 1 });
  second = postgres(pg.getConnectionUri(), { max: 1 });
});
afterEach(async () => {
  await Promise.all([first.end({ timeout: 0 }), second.end({ timeout: 0 })]);
});
afterAll(async () => {
  await pg?.stop();
});

test("only one replica executes a scan and another replica can take the next tick", async () => {
  const runFirst = scanRunner(first);
  const runSecond = scanRunner(second);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let executions = 0;
  const running = runFirst("cycles", async () => {
    executions++;
    entered.resolve();
    await release.promise;
  });
  try {
    await entered.promise;
    await runSecond("cycles", async () => {
      executions++;
    });
    await runFirst("cycles", async () => {
      executions++;
    });
    expect(executions).toBe(1);
  } finally {
    release.resolve();
    await running;
  }
  await runSecond("cycles", async () => {
    executions++;
  });
  expect(executions).toBe(2);
});

test("a failing scan releases its lock for another replica", async () => {
  await expect(
    scanRunner(first)("policy", async () => {
      throw new Error("scan failed");
    }),
  ).rejects.toThrow("scan failed");
  let executed = false;
  await scanRunner(second)("policy", async () => {
    executed = true;
  });
  expect(executed).toBe(true);
});

test("independent scans can run concurrently", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const running = scanRunner(first)("cycles", async () => {
    entered.resolve();
    await release.promise;
  });
  try {
    await entered.promise;
    let executed = false;
    await scanRunner(second)("usage", async () => {
      executed = true;
    });
    expect(executed).toBe(true);
  } finally {
    release.resolve();
    await running;
  }
});

test("session termination releases advisory ownership", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const running = scanRunner(first)("onboarding", async () => {
    entered.resolve();
    await release.promise;
  }).catch(() => {});
  try {
    await entered.promise;
    await first.end({ timeout: 0 });
    let executed = false;
    await scanRunner(second)("onboarding", async () => {
      executed = true;
    });
    expect(executed).toBe(true);
  } finally {
    release.resolve();
    await running;
  }
});
