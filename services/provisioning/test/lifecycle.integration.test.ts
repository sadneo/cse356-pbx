import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { numberLifecycleService } from "../src/lifecycle.ts";
import { didwwClient } from "../src/didww.ts";
import { numbers } from "../src/schema.ts";

const billing = vi.hoisted(() => ({
  activateNumberSubscription: vi.fn(),
  numberSubscription: vi.fn(),
  updateSubscriptionRenewal: vi.fn(),
}));
vi.mock("@pbx/runtime/auth", () => ({ billingClient: () => billing }));

type Provider = ReturnType<typeof didwwClient>;
const getDid = vi.fn<Provider["getDid"]>();
const provider = {
  ...didwwClient({ baseUrl: "http://didww.fixture/v3", apiKey: "fixture" }),
  getDid,
};
let pg: StartedPostgreSqlContainer;
let sql: ReturnType<typeof postgres>;
let id: string;
let orderId: string;
let businessId: string;
let coverageEnd: Date;

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18-alpine").start();
  sql = postgres(pg.getConnectionUri(), { max: 5, onnotice: () => {} });
  await migrate(drizzle(sql), {
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    migrationsSchema: "provisioning",
  });
});

beforeEach(async () => {
  vi.resetAllMocks();
  await sql`TRUNCATE provisioning.number_orders CASCADE`;
  id = randomUUID();
  orderId = randomUUID();
  businessId = randomUUID();
  coverageEnd = new Date(Date.now() + 7 * 86_400_000);
  await sql`INSERT INTO provisioning.number_orders (id, business_id, available_did_id, e164, kind, sku_id, trunk_id, status, didww_order_id) VALUES (${orderId}, ${businessId}, 'offer-fixture', '+16315550999', 'local', 'sku-local', 'trunk-fixture', 'active', 'order-fixture')`;
  await sql`INSERT INTO provisioning.numbers (id, business_id, e164, kind, didww_did_id, order_id) VALUES (${id}, ${businessId}, '+16315550999', 'local', 'did-fixture', ${orderId})`;
  const subscription = {
    resourceRef: "+16315550999",
    product: "local_number",
    renew: true,
    periodEnd: coverageEnd.toISOString(),
  };
  billing.activateNumberSubscription.mockResolvedValue(subscription);
  billing.numberSubscription.mockResolvedValue({ ...subscription, renew: false });
  billing.updateSubscriptionRenewal.mockResolvedValue({ ...subscription, renew: false });
  getDid.mockResolvedValue({
    id: "did-fixture",
    type: "dids",
    attributes: {
      number: "+16315550999",
      blocked: false,
      terminated: false,
      awaiting_registration: false,
      billing_cycles_count: null,
      expires_at: coverageEnd.toISOString(),
    },
    relationships: {
      order: { data: { type: "orders", id: "order-fixture" } },
      voice_in_trunk: { data: { type: "voice_in_trunks", id: "trunk-fixture" } },
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await sql?.end();
  await pg?.stop();
});

test("successful reconciliation waits an hour instead of polling healthy numbers again", async () => {
  const service = numberLifecycleService(drizzle(sql), provider);
  await service.recover();
  const [row] = await drizzle(sql).select().from(numbers);
  expect(row?.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 59 * 60_000);
  expect(row?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now() + 3_600_000);
  expect(row).toMatchObject({ leaseUntil: null, lastError: null });
  await service.recover();
  expect(getDid).toHaveBeenCalledTimes(1);
  expect(billing.activateNumberSubscription).toHaveBeenCalledTimes(1);
});

test("a replica with an old due batch skips a number another replica rescheduled", async () => {
  const db = drizzle(sql);
  const stale = await db.select().from(numbers);
  await numberLifecycleService(db, provider).recover();
  const replica = drizzle(sql);
  // Pause a replica after its due query, then resume it after the first replica finishes.
  vi.spyOn(replica, "select").mockReturnValueOnce({
    from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => stale }) }) }),
  } as unknown as ReturnType<typeof replica.select>);
  await numberLifecycleService(replica, provider).recover();
  expect(getDid).toHaveBeenCalledTimes(1);
  expect(billing.activateNumberSubscription).toHaveBeenCalledTimes(1);
});

test.each(["active", "release_scheduled"] as const)(
  "an earlier %s coverage deadline takes precedence over the hourly check",
  async (status) => {
    const deadline = new Date(Date.now() + 30 * 60_000);
    const subscription = {
      resourceRef: "+16315550999",
      product: "local_number",
      renew: status === "active",
      periodEnd: deadline.toISOString(),
    };
    billing.activateNumberSubscription.mockResolvedValue(subscription);
    billing.numberSubscription.mockResolvedValue(subscription);
    if (status === "release_scheduled")
      await sql`UPDATE provisioning.numbers SET status = ${status}, release_at = ${deadline.toISOString()} WHERE id = ${id}`;
    await numberLifecycleService(drizzle(sql), provider).recover();
    const [row] = await drizzle(sql).select().from(numbers);
    expect(row?.nextAttemptAt.getTime()).toBe(deadline.getTime());
  },
);

test("failed reconciliation retains the five-second retry and releases its lease", async () => {
  getDid.mockRejectedValueOnce(new Error("Provider unavailable"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  const before = Date.now();
  await numberLifecycleService(drizzle(sql), provider).recover();
  const [row] = await drizzle(sql).select().from(numbers);
  expect(row?.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(before + 5_000);
  expect(row?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now() + 5_000);
  expect(row?.leaseUntil).toBeNull();
  expect(row?.lastError).toBeTruthy();
});

test("a release request wakes a number while its next hourly check is still in the future", async () => {
  const service = numberLifecycleService(drizzle(sql), provider);
  await service.recover();
  expect(await service.release(businessId, id)).toMatchObject({
    number: { status: "release_scheduled" },
    releaseAt: coverageEnd.toISOString(),
  });
  const [row] = await drizzle(sql).select().from(numbers);
  expect(row?.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
  await service.recover();
  expect(getDid).toHaveBeenCalledTimes(2);
  expect(billing.numberSubscription).toHaveBeenCalledTimes(1);
});
