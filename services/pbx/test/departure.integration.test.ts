import { afterAll, beforeAll, expect, test } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { departureStatus } from "../src/departure.ts";

let pg: StartedPostgreSqlContainer;
let sql: ReturnType<typeof postgres>;

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18-alpine").start();
  sql = postgres(pg.getConnectionUri(), { onnotice: () => {} });
  await migrate(drizzle(sql), {
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    migrationsSchema: "pbx",
  });
});

afterAll(async () => {
  await sql?.end();
  await pg?.stop();
});

test("departure requires a deleted extension and no remaining extensions, including disabled ones, which are counted", async () => {
  const db = drizzle(sql);
  const businessId = randomUUID();
  const otherBusiness = randomUUID();
  expect(await departureStatus(db, businessId)).toEqual({ departed: false, extensions: 0 });
  const tombstone = { businessId: otherBusiness, deleted: true };
  const eventId = randomUUID();
  await sql`INSERT INTO pbx.outbox (id,type,aggregate_id,aggregate_version,payload)
    VALUES (${eventId},'extension.upserted',${randomUUID()},2,${JSON.stringify(tombstone)}::jsonb)`;
  expect(await departureStatus(db, businessId)).toEqual({ departed: false, extensions: 0 });
  await sql`UPDATE pbx.outbox SET payload = ${JSON.stringify({ businessId, deleted: true })}::jsonb WHERE id = ${eventId}`;
  expect(await departureStatus(db, businessId)).toEqual({ departed: true, extensions: 0 });
  const extensionId = randomUUID();
  await sql`INSERT INTO pbx.extensions (id,business_id,number,display_name,sip_username,sip_ha1,enabled)
    VALUES (${extensionId},${businessId},'101','Test',${extensionId},'test',false)`;
  expect(await departureStatus(db, businessId)).toEqual({ departed: false, extensions: 1 });
  await sql`DELETE FROM pbx.extensions WHERE id = ${extensionId}`;
  expect(await departureStatus(db, businessId)).toEqual({ departed: true, extensions: 0 });
});
