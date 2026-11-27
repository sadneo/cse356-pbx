import { afterAll, beforeAll, expect, test } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { extensionSnapshotSchema } from "@pbx/contracts/api";
import { retryUniqueViolations } from "@pbx/runtime/messaging";
import { mailboxUpsert } from "../src/voicemail.ts";

let pg: StartedPostgreSqlContainer;
let sql: ReturnType<typeof postgres>;

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18-alpine").start();
  sql = postgres(pg.getConnectionUri(), { max: 16, onnotice: () => {} });
  // The cluster's database bootstrap installs this; call search indexes depend on it.
  await sql`CREATE EXTENSION pg_trgm`;
  await migrate(drizzle(sql), {
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    migrationsSchema: "calls_media",
  });
});

afterAll(async () => {
  await sql?.end();
  await pg?.stop();
});

test("concurrent snapshots of a new extension all commit and keep the newest revision", async () => {
  const db = drizzle(sql);
  const businessId = randomUUID();
  const ids = Array.from({ length: 200 }, () => randomUUID());
  const snapshot = (id: string, revision: number) =>
    extensionSnapshotSchema.parse({
      id,
      businessId,
      assignedUserId: null,
      number: "101",
      displayName: `Front desk ${revision}`,
      sipUsername: `e_${id.replaceAll("-", "")}`,
      enabled: true,
      forwardAlways: null,
      forwardBusy: null,
      forwardNoAnswer: null,
      revision,
      sipHa1: "a".repeat(32),
    });
  // Each extension's snapshots arrive together, as when two replicas take them off the queue.
  await Promise.all(
    ids.flatMap((id) =>
      [1, 2, 3, 4].map((revision) =>
        retryUniqueViolations(() =>
          db.transaction((tx) => mailboxUpsert(tx, snapshot(id, revision))),
        ),
      ),
    ),
  );
  const rows = await sql`
    SELECT count(*)::int AS n, min(revision) AS low
    FROM calls_media.voicemail_mailboxes WHERE business_id = ${businessId}`;
  expect(rows).toEqual([{ n: ids.length, low: 4 }]);
});
