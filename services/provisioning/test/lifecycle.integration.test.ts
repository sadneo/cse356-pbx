import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { ORPCError } from "@orpc/server";
import { numberLifecycleService } from "../src/lifecycle.ts";
import { numberOrderService } from "../src/orders.ts";
import { didwwClient } from "../src/didww.ts";
import { numbers } from "../src/schema.ts";

const billing = vi.hoisted(() => ({
  activateNumberSubscription: vi.fn(),
  numberSubscription: vi.fn(),
  updateSubscriptionRenewal: vi.fn(),
  purchaseSubscription: vi.fn(),
  checkPurchase: vi.fn(),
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
test("synchronization preserves a successful concurrent release request", async () => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const stale = {
    resourceRef: "+16315550999",
    product: "local_number",
    renew: true,
    periodEnd: coverageEnd.toISOString(),
  };
  billing.activateNumberSubscription.mockImplementationOnce(async () => {
    entered.resolve();
    await resume.promise;
    return stale;
  });
  const service = numberLifecycleService(drizzle(sql), provider);
  const syncing = service.recover();
  await entered.promise;
  expect(await service.release(businessId, id)).toMatchObject({
    number: { status: "release_scheduled" },
  });
  resume.resolve();
  await syncing;
  const [row] = await drizzle(sql).select().from(numbers);
  expect(row).toMatchObject({ status: "release_scheduled", releaseAt: coverageEnd });
});

test("an expired worker cannot revive a released DID", async () => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const expired = new Date(Date.now() - 1000);
  const stale = {
    resourceRef: "+16315550999",
    product: "local_number",
    renew: true,
    periodEnd: expired.toISOString(),
  };
  billing.activateNumberSubscription.mockResolvedValue({ ...stale, renew: false });
  billing.activateNumberSubscription.mockImplementationOnce(async () => {
    entered.resolve();
    await resume.promise;
    return stale;
  });
  const state = structuredClone(await getDid("did-fixture"));
  state.attributes.expires_at = expired.toISOString();
  const remote = {
    ...provider,
    getDid: vi.fn(async () => structuredClone(state)),
    disconnectDid: vi.fn(async () => {
      state.relationships.voice_in_trunk.data = null;
      return structuredClone(state);
    }),
    setRenewal: vi.fn(async (_did: string, renew: boolean) => {
      state.attributes.terminated = !renew;
      state.attributes.billing_cycles_count = renew ? null : 0;
      return structuredClone(state);
    }),
  };
  const oldWorker = numberLifecycleService(drizzle(sql), remote).recover();
  await entered.promise;
  // Model a suspended worker whose lease expires while another replica remains live.
  await sql`UPDATE provisioning.numbers SET lease_until = now() - interval '1 second' WHERE id = ${id}`;
  await numberLifecycleService(drizzle(sql), remote).recover();
  expect((await drizzle(sql).select().from(numbers))[0]?.status).toBe("released");
  resume.resolve();
  await oldWorker;
  const [after] = await drizzle(sql).select().from(numbers);
  expect(after?.status).toBe("released");
  expect(state.attributes.terminated).toBe(true);
});

test("a release waits for provider work and preserves its immediate wakeup", async () => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const did = await getDid("did-fixture");
  getDid.mockImplementationOnce(async () => {
    entered.resolve();
    await resume.promise;
    return did;
  });
  const service = numberLifecycleService(drizzle(sql), provider);
  const syncing = service.recover();
  await entered.promise;
  const releasing = service.release(businessId, id);
  try {
    await vi.waitFor(async () => {
      const [blocked] =
        await sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%"provisioning"."numbers"%'`;
      expect(blocked!.n).toBeGreaterThan(0);
    });
  } finally {
    resume.resolve();
    await Promise.all([syncing, releasing]);
  }
  const [row] = await drizzle(sql).select().from(numbers);
  expect(row).toMatchObject({
    status: "release_scheduled",
    releaseAt: coverageEnd,
    leaseOwner: null,
    leaseUntil: null,
  });
  expect(row!.nextAttemptAt.getTime()).toBeLessThanOrEqual(Date.now());
});

test("a purchase billing rejects is never ordered from the provider", async () => {
  vi.stubEnv("DIDWW_TRUNK_ID", "trunk-fixture");
  try {
    billing.checkPurchase.mockRejectedValue(
      new ORPCError("CONFLICT", { message: "An active renewing base plan is required" }),
    );
    const placeOrder = vi.fn<Provider["placeOrder"]>();
    const orders = numberOrderService(drizzle(sql), {
      ...provider,
      resolveOffer: vi.fn(async () => ({
        number: "+16315550100",
        kind: "local" as const,
        skuId: "sku-local",
      })),
      verifyTrunk: vi.fn(async () => {}),
      placeOrder,
    } as Provider);
    const requestId = randomUUID();
    await expect(orders.purchase(businessId, requestId, "offer-new")).rejects.toThrow(
      "An active renewing base plan is required",
    );
    expect(placeOrder).not.toHaveBeenCalled();
    expect(await sql`SELECT id FROM provisioning.number_orders WHERE id = ${requestId}`).toEqual(
      [],
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

const invoiceId = randomUUID();

async function interruptedOrder() {
  await sql`DELETE FROM provisioning.numbers WHERE id = ${id}`;
  await sql`UPDATE provisioning.number_orders SET status = 'routing', coverage_end = NULL WHERE id = ${orderId}`;
  billing.purchaseSubscription.mockResolvedValue({
    subscription: { periodEnd: coverageEnd.toISOString() },
    billing: { invoice: { id: invoiceId, status: "open" } },
  });
  const did = (await getDid("did-fixture"))!;
  return {
    ...provider,
    getOrder: vi.fn<Provider["getOrder"]>(async () => ({
      id: "order-fixture",
      type: "orders",
      attributes: { status: "completed", external_reference_id: orderId },
    })),
    orderDids: vi.fn<Provider["orderDids"]>(async () => [did]),
    routeDid: vi.fn<Provider["routeDid"]>(async () => did),
  };
}

test("a routed number is billed and activated even while its invoice is unpaid", async () => {
  const remote = await interruptedOrder();
  const service = numberOrderService(drizzle(sql), remote);
  await service.recover();
  expect(await service.get(businessId, orderId)).toMatchObject({
    status: "active",
    billingInvoiceId: invoiceId,
    coverageEnd: coverageEnd.toISOString(),
    phoneNumber: { number: "+16315550999", status: "active" },
  });
  expect(billing.purchaseSubscription).toHaveBeenCalledWith({
    businessId,
    requestId: orderId,
    product: "local_number",
    quantity: 1,
    resourceRef: "+16315550999",
  });
});

test("a billing rejection after routing stops the provider renewal and closes the order", async () => {
  const remote = await interruptedOrder();
  billing.purchaseSubscription.mockRejectedValue(
    new ORPCError("CONFLICT", { message: "Pay overdue invoices before purchasing" }),
  );
  const did = (await getDid("did-fixture"))!;
  const setRenewal = vi.fn<Provider["setRenewal"]>(async () => ({
    ...did,
    attributes: { ...did.attributes, terminated: true, billing_cycles_count: 0 },
  }));
  const service = numberOrderService(drizzle(sql), { ...remote, setRenewal });
  await service.recover();
  expect(setRenewal).toHaveBeenCalledWith("did-fixture", false);
  expect(await service.get(businessId, orderId)).toMatchObject({
    status: "provider_failed",
    lastError: "Billing rejected the routed number: Pay overdue invoices before purchasing",
    phoneNumber: null,
  });
  const [order] = await sql`SELECT closed_at FROM provisioning.number_orders WHERE id = ${orderId}`;
  expect(order?.closed_at).toBeTruthy();
  expect(billing.activateNumberSubscription).not.toHaveBeenCalled();
});

test("a failed renewal stop after a billing rejection leaves the order open for retry", async () => {
  const remote = await interruptedOrder();
  billing.purchaseSubscription.mockRejectedValue(
    new ORPCError("CONFLICT", { message: "Pay overdue invoices before purchasing" }),
  );
  const setRenewal = vi.fn<Provider["setRenewal"]>(async () => {
    throw new Error("Provider unavailable");
  });
  const service = numberOrderService(drizzle(sql), { ...remote, setRenewal });
  await service.recover();
  const [order] =
    await sql`SELECT status, closed_at, lease_owner FROM provisioning.number_orders WHERE id = ${orderId}`;
  expect(order).toMatchObject({ status: "routing", closed_at: null, lease_owner: null });
});

test("a provider-canceled order closes without billing so the number can be ordered again", async () => {
  const remote = await interruptedOrder();
  await sql`UPDATE provisioning.number_orders SET status = 'processing' WHERE id = ${orderId}`;
  remote.getOrder.mockResolvedValue({
    id: "order-fixture",
    type: "orders",
    attributes: { status: "canceled", external_reference_id: orderId },
  });
  remote.orderDids.mockResolvedValue([]);
  await numberOrderService(drizzle(sql), remote).recover();
  const [order] =
    await sql`SELECT status, closed_at FROM provisioning.number_orders WHERE id = ${orderId}`;
  expect(order?.status).toBe("provider_failed");
  expect(order?.closed_at).toBeTruthy();
  expect(billing.purchaseSubscription).not.toHaveBeenCalled();
});

test("a superseded order worker cannot route a number after its replacement completes", async () => {
  const remote = await interruptedOrder();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const order = await remote.getOrder("order-fixture");
  // Pause the first worker in its first provider call, after it has checked its lease.
  remote.getOrder.mockImplementationOnce(async () => {
    entered.resolve();
    await resume.promise;
    return order;
  });
  const oldWorker = numberOrderService(drizzle(sql), remote).recover();
  try {
    await entered.promise;
    await sql`UPDATE provisioning.number_orders SET lease_until = now() - interval '1 second' WHERE id = ${orderId}`;
    await numberOrderService(drizzle(sql), remote).recover();
  } finally {
    resume.resolve();
    await oldWorker;
  }
  expect(remote.routeDid).toHaveBeenCalledTimes(1);
  const [row] =
    await sql`SELECT status, lease_owner FROM provisioning.number_orders WHERE id = ${orderId}`;
  expect(row).toMatchObject({ status: "active", lease_owner: null });
  expect(
    await sql`SELECT count(*)::int AS count FROM provisioning.numbers WHERE order_id = ${orderId}`,
  ).toEqual([{ count: 1 }]);
});

test("provider routing holds no transaction, and a worker that lost its lease writes nothing", async () => {
  const remote = await interruptedOrder();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const did = (await getDid("did-fixture"))!;
  remote.routeDid.mockImplementationOnce(async () => {
    entered.resolve();
    await resume.promise;
    return did;
  });
  const work = numberOrderService(drizzle(sql), remote).recover();
  const replacement = randomUUID();
  try {
    await entered.promise;
    const [open] =
      await sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`;
    expect(open).toEqual({ n: 0 });
    // Another worker takes the order over while the provider call is in flight.
    await sql`UPDATE provisioning.number_orders SET lease_owner = ${replacement}, lease_until = now() + interval '5 minutes' WHERE id = ${orderId}`;
  } finally {
    resume.resolve();
    await work;
  }
  const [order] =
    await sql`SELECT status, lease_owner FROM provisioning.number_orders WHERE id = ${orderId}`;
  expect(order).toMatchObject({ status: "routing", lease_owner: replacement });
  expect(
    await sql`SELECT count(*)::int AS count FROM provisioning.numbers WHERE order_id = ${orderId}`,
  ).toEqual([{ count: 0 }]);
});
