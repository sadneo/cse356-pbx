import { afterAll, beforeAll, expect, test } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { importKamailioCdrs } from "../src/legs.ts";
import { kamailioCdrs } from "../src/schema.ts";

let pg: StartedPostgreSqlContainer;
let sql: ReturnType<typeof postgres>;

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18-alpine").start();
  sql = postgres(pg.getConnectionUri(), { onnotice: () => {} });
  await migrate(drizzle(sql), {
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    migrationsSchema: "telephony",
  });
});

afterAll(async () => {
  await sql?.end();
  await pg?.stop();
});

test("invalid Kamailio call records are dropped without holding back the rest of the batch", async () => {
  const db = drizzle(sql);
  const businessId = randomUUID();
  const record = (callId: string, caller: string) => ({
    callId,
    fromTag: "tag",
    businessId,
    extensionId: null,
    caller,
    callee: "101",
    startedAt: new Date("2026-01-01T00:00:00Z"),
    answeredAt: new Date("2026-01-01T00:00:02Z"),
    endedAt: new Date("2026-01-01T00:01:02Z"),
    sipCode: 200,
    vendor: null,
    did: null,
    sessionId: null,
  });
  await db
    .insert(kamailioCdrs)
    .values([
      record("good-1@pbx.test", "102"),
      record("empty-caller@pbx.test", ""),
      record("long-caller@pbx.test", "1".repeat(201)),
      record("good-2@pbx.test", "103"),
    ]);
  await importKamailioCdrs(db);
  expect(await sql`SELECT count(*)::int AS n FROM telephony.kamailio_cdrs`).toEqual([{ n: 0 }]);
  const events =
    await sql`SELECT payload->>'caller' AS caller FROM telephony.outbox WHERE type = 'call.leg.ended' ORDER BY 1`;
  expect(events).toEqual([{ caller: "102" }, { caller: "103" }]);
});
