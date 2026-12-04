import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { stripeFixture } from "./stripe.ts";
import { Billing } from "../src/onboarding.ts";
import { createGateway } from "../src/gateway.ts";
import { invoiceService } from "../src/invoices.ts";
import { cancelSubscriptions, subscriptionService } from "../src/subscriptions.ts";
import { cycleService as createCycleService } from "../src/cycles.ts";
import { billingPolicyService } from "../src/policy.ts";
import { usageService } from "../src/usage.ts";
import { usageLegs, type Database } from "../src/schema.ts";
import { subscriptionPrice } from "../src/catalog.ts";
import { Temporal } from "temporal-polyfill";
import { revenueForecast } from "../src/forecast.ts";
import { creditService } from "../src/credit.ts";
import { currentPrices, savePrices } from "../src/prices.ts";
import { withSale } from "./sale.ts";
import { Decimal } from "../src/decimal.ts";

const stripe = stripeFixture();
const cycleService = (
  db: Parameters<typeof createCycleService>[0],
  billing: Parameters<typeof createCycleService>[1],
) => createCycleService(db, billing, async () => false);
let pg: StartedPostgreSqlContainer;
let sql: ReturnType<typeof postgres>;
let businessId: string;
let origin: string;

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18-alpine").start();
  sql = postgres(pg.getConnectionUri(), { max: 5, onnotice: () => {} });
  await migrate(drizzle(sql), {
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    migrationsSchema: "billing",
  });
  stripe.server.listen(0, "127.0.0.1");
  await once(stripe.server, "listening");
  const address = stripe.server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  origin = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  await sql`TRUNCATE billing.accounts CASCADE`;
  businessId = randomUUID();
  vi.stubEnv("STRIPE_API_URL", origin);
  vi.stubEnv("STRIPE_SECRET_KEY", "integration-only-stripe-key");
  vi.stubEnv("STRIPE_PUBLIC_KEY", "pk_fixture");
  const billing = new Billing(
    drizzle(sql),
    createGateway(origin, "integration-only-stripe-key"),
    "pk_fixture",
    async () => ({ timezone: "America/New_York" }),
  );
  const setup = await billing.setup(businessId);
  await billingPolicyService(drizzle(sql)).refresh(businessId);
  stripe.confirm(setup.setupIntentId);
  expect(await billing.complete(businessId, setup.setupIntentId)).toMatchObject({
    status: "active",
  });
  expect(await sql`SELECT policy_published FROM billing.accounts`).toEqual([
    { policy_published: false },
  ]);
  await billingPolicyService(drizzle(sql)).recover();
});

afterEach(() => {
  stripe.declinedMethods.clear();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  stripe.server.closeAllConnections();
  await new Promise<void>((resolve) => stripe.server.close(() => resolve()));
  await sql?.end();
  await pg?.stop();
});

test.each([
  "extension",
  "call_recording",
  "international_calling",
  "local_number",
  "toll_free_number",
] as const)(
  "flash sale %s purchases are free once and renew at the regular price",
  async (product) => {
    const db = drizzle(sql);
    const live = await currentPrices(db);
    const saleAt = new Date(Date.now() + 86_400_000);
    saleAt.setUTCHours(9, 0, 0, 0);
    await savePrices(db, live.version, withSale(live.regularPrices), "test");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(saleAt);
    try {
      const collection = invoiceService(db);
      const subscriptions = subscriptionService(db, collection);
      const number = product === "local_number" || product === "toll_free_number";
      const result = await subscriptions.purchase({
        businessId,
        requestId: randomUUID(),
        product,
        quantity: 1,
        resourceRef: number ? "+18005550999" : null,
      });
      expect(result.billing.invoice).toMatchObject({ amountCents: "0", status: "paid" });
      expect(result.billing.attempts).toHaveLength(0);
      expect(result.subscription.unitPrice).toBe(subscriptionPrice(live.regularPrices, product));
      if (number)
        await subscriptions.activateNumber(businessId, result.subscription.id, "+18005550999");
      await savePrices(db, live.version + 1, live.regularPrices, "test");
      vi.setSystemTime(new Date(result.subscription.periodEnd));
      await cycleService(db, collection).recover();
      const renewed = await subscriptions.get(businessId, result.subscription.id);
      expect(renewed.invoiceStatus).toBe("paid");
      const invoice = await collection.get(businessId, renewed.invoiceId);
      const [line] =
        await sql`SELECT amount_cents FROM billing.invoice_lines WHERE invoice_id = ${invoice.invoice.id} AND source_ref = ${result.subscription.id}`;
      expect(line?.amount_cents).toBe(
        new Decimal(subscriptionPrice(live.regularPrices, product)).times("100").toString(),
      );
    } finally {
      vi.useRealTimers();
      await sql`TRUNCATE billing.accounts CASCADE`;
      await sql`DELETE FROM billing.price_lists WHERE version > 1`;
    }
  },
);

test("sale calls consume included minutes and stay free across the sale's end", async () => {
  const db = drizzle(sql);
  const live = await currentPrices(db);
  await savePrices(db, live.version, withSale(live.regularPrices), "test");
  const end = new Date(
    Temporal.Instant.fromEpochMilliseconds(Date.now())
      .toZonedDateTimeISO("America/New_York")
      .add({ days: 1 })
      .withPlainTime("08:01").epochMilliseconds,
  );
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(end);
  try {
    await insertUsageLeg(false, 14940);
    await usageService(db).recover();
    const id = await insertUsageLeg(false, 120);
    await usageService(db).recover();
    const [charge] =
      await sql`SELECT charge_cents, cost_cents, included_seconds FROM billing.usage_legs WHERE rating_status = 'rated' AND id = ${id}`;
    expect(charge).toMatchObject({ charge_cents: "0", included_seconds: 60 });
    expect(charge!.cost_cents).not.toBe("0");
    expect(await usageService(db).summary(businessId)).toMatchObject({
      usedSeconds: 15000,
      remainingSeconds: 0,
    });
    const normal = await insertUsageLeg(false, 30);
    await usageService(db).recover();
    expect(
      await sql`SELECT included_seconds FROM billing.usage_legs WHERE rating_status = 'rated' AND id = ${normal}`,
    ).toEqual([{ included_seconds: 0 }]);
    expect(await usageService(db).summary(businessId)).toMatchObject({ chargeCents: "0.99999" });
  } finally {
    vi.useRealTimers();
    await sql`TRUNCATE billing.accounts CASCADE`;
    await sql`DELETE FROM billing.price_lists WHERE version > 1`;
  }
});

async function unpaidRenewal() {
  const [plan] =
    await sql`SELECT id, period_start FROM billing.subscription_items WHERE business_id = ${businessId} AND product = 'plan'`;
  if (!plan) throw new Error("Missing base plan");
  await sql.begin(async (tx) => {
    const [period] =
      await tx`SELECT ${plan.period_start}::timestamptz AS boundary, ((${plan.period_start}::timestamptz AT TIME ZONE 'America/New_York' - interval '7 days') AT TIME ZONE 'America/New_York') AS previous`;
    await tx`UPDATE billing.accounts SET signed_up_at = ${period!.previous}, next_billing_at = ${period!.boundary}, paid_through = ${period!.boundary} WHERE business_id = ${businessId}`;
    await tx`UPDATE billing.subscription_items SET effective_at = ${period!.previous}, period_start = ${period!.previous}, period_end = ${period!.boundary} WHERE business_id = ${businessId}`;
    await tx`UPDATE billing.subscription_periods SET period_start = ${period!.previous}, period_end = ${period!.boundary} WHERE subscription_id = ${plan.id}`;
    await tx`UPDATE billing.invoices SET created_at = ${period!.previous}, period_start = ${period!.previous}, period_end = ${period!.boundary} WHERE business_id = ${businessId}`;
  });
  const [account] =
    await sql`SELECT payment_method_id FROM billing.accounts WHERE business_id = ${businessId}`;
  stripe.declinedMethods.add(account!.payment_method_id);
  await cycleService(drizzle(sql), invoiceService(drizzle(sql))).recover();
  const [cycle] =
    await sql`SELECT invoice_id FROM billing.billing_cycles WHERE business_id = ${businessId}`;
  if (!cycle) throw new Error("Missing renewal invoice");
  return { planId: plan.id as string, invoiceId: cycle.invoice_id as string };
}

test("an unpaid renewal can stop future charges while its debt and reactivation checks remain", async () => {
  const { planId, invoiceId } = await unpaidRenewal();
  const collection = invoiceService(drizzle(sql));
  const subscriptions = subscriptionService(drizzle(sql), collection);
  const before = await collection.get(businessId, invoiceId);
  expect(before.invoice).toMatchObject({ status: "open", amountCents: "899" });
  await sql`UPDATE billing.billing_cycles SET period_start = now() - interval '25 hours' WHERE business_id = ${businessId}`;
  await billingPolicyService(drizzle(sql)).refresh(businessId);
  expect(await sql`SELECT status FROM billing.accounts`).toEqual([{ status: "past_due" }]);
  await expect(
    subscriptions.purchase({
      businessId,
      requestId: randomUUID(),
      product: "plan",
      quantity: 1,
      resourceRef: null,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await subscriptions.update(businessId, planId, false)).toMatchObject({ renew: false });
  expect(await subscriptions.update(businessId, planId, false)).toMatchObject({ renew: false });
  await expect(subscriptions.update(businessId, planId, true)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect((await collection.get(businessId, invoiceId)).invoice).toEqual(before.invoice);
});

test("declined renewals follow the retry schedule and stop after two weeks", async () => {
  const { invoiceId } = await unpaidRenewal();
  const attempts = () =>
    sql`SELECT count(*)::int AS count FROM billing.payment_attempts WHERE invoice_id = ${invoiceId}`;
  expect(
    await sql`SELECT c.next_attempt_at - i.created_at = interval '1 hour' AS scheduled FROM billing.billing_cycles c JOIN billing.invoices i ON i.id = c.invoice_id WHERE c.invoice_id = ${invoiceId}`,
  ).toEqual([{ scheduled: true }]);
  expect(await attempts()).toEqual([{ count: 1 }]);
  await sql`UPDATE billing.invoices SET created_at = now() - interval '15 days' WHERE id = ${invoiceId}`;
  await sql`UPDATE billing.billing_cycles SET next_attempt_at = now() WHERE invoice_id = ${invoiceId}`;
  const cycles = cycleService(drizzle(sql), invoiceService(drizzle(sql)));
  await cycles.recover();
  expect(await attempts()).toEqual([{ count: 2 }]);
  expect(
    await sql`SELECT next_attempt_at FROM billing.billing_cycles WHERE invoice_id = ${invoiceId}`,
  ).toEqual([{ next_attempt_at: null }]);
  await cycles.recover();
  expect(await attempts()).toEqual([{ count: 2 }]);
});

test("unchanged overdue accounts with open invoices are not locked on each policy scan", async () => {
  await unpaidRenewal();
  await sql`UPDATE billing.billing_cycles SET period_start = now() - interval '25 hours' WHERE business_id = ${businessId}`;
  await billingPolicyService(drizzle(sql)).refresh(businessId);
  expect(await sql`SELECT status FROM billing.accounts`).toEqual([{ status: "past_due" }]);
  let locks = 0;
  const probe = postgres(pg.getConnectionUri(), {
    max: 1,
    debug: (_connection, query) => {
      if (query.toLowerCase().includes("for update")) locks++;
    },
  });
  try {
    const policy = billingPolicyService(drizzle(probe));
    await policy.recover();
    await policy.recover();
    expect(locks).toBe(0);
  } finally {
    await probe.end();
  }
});

test("payment durably schedules policy recovery and an idempotent replay leaves it published", async () => {
  const { invoiceId } = await unpaidRenewal();
  await sql`UPDATE billing.billing_cycles SET period_start = now() - interval '25 hours' WHERE business_id = ${businessId}`;
  await billingPolicyService(drizzle(sql)).refresh(businessId);
  stripe.declinedMethods.clear();
  const collection = invoiceService(drizzle(sql));
  expect((await collection.collect(businessId, invoiceId)).invoice.status).toBe("paid");
  expect(await sql`SELECT status, policy_published FROM billing.accounts`).toEqual([
    { status: "past_due", policy_published: false },
  ]);
  await billingPolicyService(drizzle(sql)).recover();
  expect(await sql`SELECT status, policy_published FROM billing.accounts`).toEqual([
    { status: "active", policy_published: true },
  ]);
  await collection.collect(businessId, invoiceId);
  expect(await sql`SELECT policy_published FROM billing.accounts`).toEqual([
    { policy_published: true },
  ]);
});

test("a newly expired deadline is published once", async () => {
  await sql`UPDATE billing.accounts SET paid_through = now() - interval '2 days', past_due_at = now() - interval '1 day' WHERE business_id = ${businessId}`;
  await sql`UPDATE billing.subscription_periods SET period_start = now() - interval '9 days', period_end = now() - interval '2 days'`;
  const policy = billingPolicyService(drizzle(sql));
  await policy.recover();
  const [first] = await sql`SELECT status, revision FROM billing.accounts`;
  expect(first?.status).toBe("past_due");
  await policy.recover();
  expect(await sql`SELECT status, revision FROM billing.accounts`).toEqual([first]);
});

async function shiftPeriod(days: number) {
  await sql`UPDATE billing.accounts SET signed_up_at = signed_up_at - ${days} * interval '1 day', next_billing_at = next_billing_at - ${days} * interval '1 day', paid_through = paid_through - ${days} * interval '1 day' WHERE business_id = ${businessId}`;
  await sql`UPDATE billing.subscription_items SET effective_at = effective_at - ${days} * interval '1 day', period_start = period_start - ${days} * interval '1 day', period_end = period_end - ${days} * interval '1 day' WHERE business_id = ${businessId}`;
  await sql`UPDATE billing.subscription_periods SET period_start = period_start - ${days} * interval '1 day', period_end = period_end - ${days} * interval '1 day' WHERE subscription_id IN (SELECT id FROM billing.subscription_items WHERE business_id = ${businessId})`;
  await sql`UPDATE billing.invoices SET created_at = created_at - ${days} * interval '1 day', period_start = period_start - ${days} * interval '1 day', period_end = period_end - ${days} * interval '1 day' WHERE business_id = ${businessId}`;
}

/** `sessionId` defaults to the leg's own id, which makes the leg its session's caller leg. */
async function insertUsageLeg(
  incoming = false,
  answeredSeconds = 30,
  did = "+18005550999",
  sessionId?: string,
) {
  const id = randomUUID();
  const endedAt = new Date();
  const leg = {
    source: "freeswitch" as const,
    sourceLegId: id,
    sessionId: sessionId ?? id,
    businessId,
    direction: incoming ? ("incoming" as const) : ("outgoing" as const),
    caller: "+12015550100",
    callee: "+12015550101",
    extensionId: null,
    extensionIds: [],
    did: incoming ? did : null,
    external: !incoming,
    vendor: incoming ? null : ("us" as const),
    startedAt: new Date(endedAt.getTime() - (answeredSeconds + 1) * 1000).toISOString(),
    answeredAt: new Date(endedAt.getTime() - answeredSeconds * 1000).toISOString(),
    endedAt: endedAt.toISOString(),
    answeredSeconds,
    outcome: "answered" as const,
  };
  await drizzle(sql)
    .insert(usageLegs)
    .values({
      ...leg,
      id,
      endedAt,
      startedAt: new Date(leg.startedAt),
      answeredAt: new Date(leg.answeredAt),
      payload: leg,
    });
  return id;
}

test("undoing a plan cancellation keeps phone numbers renewing", async () => {
  const db = drizzle(sql);
  const subscriptions = subscriptionService(db, invoiceService(db));
  const numberId = randomUUID();
  await subscriptions.purchase({
    businessId,
    requestId: numberId,
    product: "local_number",
    quantity: 1,
    resourceRef: "+16315550998",
  });
  await subscriptions.activateNumber(businessId, numberId, "+16315550998");
  const [plan] =
    await sql`SELECT id FROM billing.subscription_items WHERE business_id = ${businessId} AND product = 'plan'`;
  await subscriptions.update(businessId, plan!.id, false);
  expect((await subscriptions.get(businessId, numberId)).status).toBe("cancel_scheduled");
  await subscriptions.update(businessId, plan!.id, true);
  expect((await subscriptions.get(businessId, numberId)).status).toBe("active");
  await shiftPeriod(7);
  await cycleService(db, invoiceService(db)).recover();
  expect(
    await sql`SELECT renew, retired_at FROM billing.subscription_items WHERE id = ${numberId}`,
  ).toEqual([{ renew: true, retired_at: null }]);
});

test.each(["paid", "unpaid"] as const)(
  "only a %s current renewal can extend plan and number coverage again",
  async (payment) => {
    const db = drizzle(sql);
    const collection = invoiceService(db);
    const subscriptions = subscriptionService(db, collection);
    const requestId = randomUUID();
    await subscriptions.purchase({
      businessId,
      requestId,
      product: "local_number",
      quantity: 1,
      resourceRef: "+16315550999",
    });
    await subscriptions.activateNumber(businessId, requestId, "+16315550999");
    await shiftPeriod(7);
    const [account] =
      await sql`SELECT payment_method_id FROM billing.accounts WHERE business_id = ${businessId}`;
    stripe.declinedMethods.add(account!.payment_method_id);
    const cycles = cycleService(db, collection);
    await cycles.recover();
    const first = await subscriptions.get(businessId, requestId);
    expect(first.invoiceStatus).toBe("open");
    if (payment === "paid") {
      stripe.declinedMethods.clear();
      await collection.collect(businessId, first.invoiceId);
    }
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(new Date(first.periodEnd).getTime() + 3_600_000));
      await cycles.recover();
      const items = (await subscriptions.list(businessId)).items;
      for (const item of items) {
        expect(item.renew).toBe(payment === "paid");
        expect(item.status).toBe(payment === "paid" ? "active" : "ended");
      }
      const [count] =
        await sql`SELECT count(*)::int AS n FROM billing.invoices WHERE business_id = ${businessId} AND kind = 'renewal' AND total_cents > 0`;
      expect(count!.n).toBe(payment === "paid" ? 2 : 1);
      if (payment === "unpaid") {
        stripe.declinedMethods.clear();
        expect((await collection.collect(businessId, first.invoiceId)).invoice.status).toBe("paid");
        expect((await subscriptions.get(businessId, requestId)).status).toBe("ended");
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

test("entitlements require accepted current coverage and survive scheduled cancellation", async () => {
  const db = drizzle(sql);
  const collection = invoiceService(db);
  const subscriptions = subscriptionService(db, collection);
  const none = { extensionLimit: 0, internationalCalling: false, callRecording: false };
  expect(await subscriptions.entitlements(randomUUID())).toEqual(none);
  expect(await subscriptions.entitlements(businessId)).toEqual({ ...none, extensionLimit: 5 });
  const [account] =
    await sql`SELECT payment_method_id FROM billing.accounts WHERE business_id = ${businessId}`;
  stripe.declinedMethods.add(account!.payment_method_id);
  const international = await subscriptions.purchase({
    businessId,
    requestId: randomUUID(),
    product: "international_calling",
    quantity: 1,
    resourceRef: null,
  });
  stripe.declinedMethods.clear();
  expect((await subscriptions.entitlements(businessId)).internationalCalling).toBe(false);
  await collection.collect(businessId, international.subscription.invoiceId);
  await subscriptions.purchase({
    businessId,
    requestId: randomUUID(),
    product: "extension",
    quantity: 3,
    resourceRef: null,
  });
  const recording = await subscriptions.purchase({
    businessId,
    requestId: randomUUID(),
    product: "call_recording",
    quantity: 1,
    resourceRef: null,
  });
  const expected = { extensionLimit: 8, internationalCalling: true, callRecording: true };
  expect(await subscriptions.entitlements(businessId)).toEqual(expected);
  const [plan] =
    await sql`SELECT id, period_end FROM billing.subscription_items WHERE product = 'plan' AND business_id = ${businessId}`;
  await subscriptions.update(businessId, plan!.id, false);
  await subscriptions.update(businessId, recording.subscription.id, false);
  expect(await subscriptions.entitlements(businessId)).toEqual(expected);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(plan!.period_end));
    expect(await subscriptions.entitlements(businessId)).toEqual(none);
  } finally {
    vi.useRealTimers();
  }
});

test.each(["declined", "processing"] as const)(
  "renewing entitlements survive period close while payment is %s",
  async (payment) => {
    const db = drizzle(sql);
    const collection = invoiceService(db);
    const subscriptions = subscriptionService(db, collection);
    for (const product of ["extension", "international_calling", "call_recording"] as const)
      await subscriptions.purchase({
        businessId,
        requestId: randomUUID(),
        product,
        quantity: product === "extension" ? 3 : 1,
        resourceRef: null,
      });
    const expected = { extensionLimit: 8, internationalCalling: true, callRecording: true };
    expect(await subscriptions.entitlements(businessId)).toEqual(expected);
    await shiftPeriod(7);
    const [account] =
      await sql`SELECT payment_method_id FROM billing.accounts WHERE business_id = ${businessId}`;
    const [plan] =
      await sql`SELECT id, period_end FROM billing.subscription_items WHERE business_id = ${businessId} AND product = 'plan'`;
    const methods = payment === "declined" ? stripe.declinedMethods : stripe.processingMethods;
    methods.add(account!.payment_method_id);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const boundary = new Date(plan!.period_end);
      vi.setSystemTime(boundary);
      expect(await subscriptions.entitlements(businessId)).toEqual(expected);
      await cycleService(db, collection).recover();
      const renewed = await subscriptions.get(businessId, plan!.id);
      expect(renewed.invoiceStatus).toBe("open");
      await billingPolicyService(db).recover();
      expect(
        (await sql`SELECT status FROM billing.accounts WHERE business_id = ${businessId}`)[0]!
          .status,
      ).toBe("active");
      expect(await subscriptions.entitlements(businessId)).toEqual(expected);
      await collection.collect(businessId, renewed.invoiceId);
      if (payment === "processing") {
        const intent = [...stripe.payments.values()].find(
          (row) => row.metadata.invoice_id === renewed.invoiceId,
        )!;
        intent.status = "succeeded";
        intent.amount_received = intent.amount;
        await collection.collect(businessId, renewed.invoiceId);
        expect(await subscriptions.entitlements(businessId)).toEqual(expected);
      } else {
        vi.setSystemTime(new Date(new Date(renewed.periodEnd).getTime() + 1));
        const none = { extensionLimit: 0, internationalCalling: false, callRecording: false };
        expect(await subscriptions.entitlements(businessId)).toEqual(none);
        await cycleService(db, collection).recover();
        expect(await subscriptions.entitlements(businessId)).toEqual(none);
      }
    } finally {
      methods.clear();
      vi.useRealTimers();
    }
  },
);

test("restarting a cancelled account without any debt", async () => {
  const db = drizzle(sql);
  const subscriptions = subscriptionService(db, invoiceService(db));
  const [plan] =
    await sql`SELECT id FROM billing.subscription_items WHERE business_id = ${businessId} AND product = 'plan'`;
  await subscriptions.update(businessId, plan!.id, false);
  await shiftPeriod(9);
  await cycleService(db, invoiceService(db)).recover();
  await billingPolicyService(db).recover();
  expect(
    await sql`SELECT count(*)::int AS n FROM billing.invoices WHERE business_id = ${businessId} AND status = 'open'`,
  ).toEqual([{ n: 0 }]);
  const result = await subscriptions.purchase({
    businessId,
    requestId: randomUUID(),
    product: "plan",
    quantity: 1,
    resourceRef: null,
  });
  expect(result.billing.invoice.status).toBe("paid");
  await billingPolicyService(db).recover();
  expect(await sql`SELECT status FROM billing.accounts`).toEqual([{ status: "active" }]);
});

/** Holds the account row as a period close does until the returned function is called. */
async function holdAccount() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let locked!: () => void;
  const lockTaken = new Promise<void>((resolve) => (locked = resolve));
  const holder = sql.begin(async (tx) => {
    await tx`SELECT 1 FROM billing.accounts WHERE business_id = ${businessId} FOR UPDATE`;
    locked();
    await held;
  });
  await lockTaken;
  return async () => {
    release();
    await holder;
  };
}

/** A client whose lock waits give up quickly, as Billing's do. */
async function withLockTimeout<T>(work: (db: Database) => Promise<T>) {
  const impatient = postgres(pg.getConnectionUri(), {
    max: 2,
    onnotice: () => {},
    connection: { lock_timeout: 100 },
  });
  try {
    return await work(drizzle(impatient));
  } finally {
    await impatient.end();
  }
}

test("rating moves a locked account's legs behind other work and rates them once it frees", async () => {
  const legs = [
    { id: await insertUsageLeg(), businessId },
    { id: await insertUsageLeg(), businessId },
  ];
  const release = await holdAccount();
  try {
    await withLockTimeout((db) => usageService(db).rateEach(legs));
  } finally {
    await release();
  }
  expect(
    await sql`SELECT rating_status, next_rating_at > now() AS deferred FROM billing.usage_legs`,
  ).toEqual(legs.map(() => ({ rating_status: "pending", deferred: true })));
  await sql`UPDATE billing.usage_legs SET next_rating_at = now()`;
  await usageService(drizzle(sql)).recover();
  expect(await sql`SELECT rating_status FROM billing.usage_legs`).toEqual(
    legs.map(() => ({ rating_status: "rated" })),
  );
});

test("the usage summary answers while a period close holds the account", async () => {
  const release = await holdAccount();
  try {
    await expect(
      withLockTimeout((db) => usageService(db).summary(businessId)),
    ).resolves.toMatchObject({ usedSeconds: 0 });
  } finally {
    await release();
  }
});

test("a renewal itemizes each call in end order after its other lines", async () => {
  const db = drizzle(sql);
  const collection = invoiceService(db);
  const deferredId = randomUUID();
  await collection.create({
    businessId,
    requestId: deferredId,
    items: [{ description: "Small purchase", amountCents: "10", sourceRef: null }],
  });
  expect((await collection.get(businessId, deferredId)).invoice.status).toBe("deferred");
  for (const seconds of [249 * 60, 90, 30]) await insertUsageLeg(false, seconds);
  await usageService(db).recover();
  const calls = await sql`
    SELECT id, charge_cents, billable_seconds, included_seconds, session_id, source_leg_id,
      callee, ended_at
    FROM billing.usage_legs ORDER BY ended_at, id`;
  expect(calls).toHaveLength(3);
  const [account] =
    await sql`SELECT next_billing_at FROM billing.accounts WHERE business_id = ${businessId}`;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(account!.next_billing_at));
    // Two calls per chunk: the third lands in a second chunk.
    await createCycleService(db, collection, async () => false, { chunk: 2 }).recover();
  } finally {
    vi.useRealTimers();
  }
  const [cycle] =
    await sql`SELECT invoice_id FROM billing.billing_cycles WHERE business_id = ${businessId}`;
  const lines = await sql`
    SELECT position, source_ref, source_invoice_id, description, unit_price, amount_cents
    FROM billing.invoice_lines WHERE invoice_id = ${cycle!.invoice_id} ORDER BY position`;
  const first = lines.length - calls.length;
  expect(lines.map((line) => line.position)).toEqual(lines.map((_, index) => index));
  expect(lines.slice(first)).toEqual(
    calls.map((call, index) => ({
      position: first + index,
      source_ref: call.id,
      source_invoice_id: null,
      description: `Call ${call.session_id}, leg ${call.source_leg_id}, ${call.callee}, ended ${new Date(call.ended_at).toISOString()}: ${call.billable_seconds}s, ${call.included_seconds}s included`,
      unit_price: new Decimal(call.charge_cents).div("100").toString(),
      amount_cents: call.charge_cents,
    })),
  );
  expect(lines.slice(0, first)).toContainEqual(
    expect.objectContaining({ source_invoice_id: deferredId, amount_cents: "10" }),
  );
  expect(
    await sql`
      SELECT i.exact_amount_cents = sum(l.amount_cents) AS balanced
      FROM billing.invoices i JOIN billing.invoice_lines l ON l.invoice_id = i.id
      WHERE i.id = ${cycle!.invoice_id} GROUP BY i.id`,
  ).toEqual([{ balanced: true }]);
  expect(
    await sql`SELECT count(*)::int AS n FROM billing.usage_legs WHERE invoice_id = ${cycle!.invoice_id}`,
  ).toEqual([{ n: 3 }]);
});

test("an invoice returns its first charges and pages through the rest in order", async () => {
  const collection = invoiceService(drizzle(sql));
  const invoiceId = randomUUID();
  const charges = Array.from({ length: 250 }, (_, index) => ({
    description: `Charge ${index}`,
    amountCents: "1",
    sourceRef: null,
  }));
  await collection.create({ businessId, requestId: invoiceId, items: charges });
  const detail = await collection.get(businessId, invoiceId);
  expect(detail.items.map((item) => item.description)).toEqual(
    charges.slice(0, 100).map((charge) => charge.description),
  );
  const seen = [...detail.items];
  let cursor = detail.nextItemsCursor;
  while (cursor) {
    const page = await collection.items(businessId, invoiceId, 60, cursor);
    seen.push(...page.items);
    cursor = page.nextCursor;
  }
  expect(seen).toEqual(charges.map((charge) => ({ ...charge, sourceInvoiceId: null })));
  expect((await collection.items(businessId, invoiceId, 1000)).items).toHaveLength(250);
  await expect(collection.items(businessId, invoiceId, 10, "not-a-cursor")).rejects.toThrow(
    "Invalid cursor",
  );
  await expect(collection.items(randomUUID(), invoiceId, 10)).rejects.toThrow("Invoice not found");
});

test("a renewal stays hidden while it itemizes and resumes without the account lock", async () => {
  const db = drizzle(sql);
  const collection = invoiceService(db);
  for (let i = 0; i < 3; i++) await insertUsageLeg();
  await usageService(db).recover();
  const [account] = await sql`SELECT next_billing_at FROM billing.accounts`;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(account!.next_billing_at));
    await cycleService(db, collection).recover();
  } finally {
    vi.useRealTimers();
  }
  const [cycle] = await sql`SELECT invoice_id FROM billing.billing_cycles`;
  const invoiceId = cycle!.invoice_id as string;
  const complete =
    await sql`SELECT * FROM billing.invoice_lines WHERE invoice_id = ${invoiceId} ORDER BY position`;
  // A restart after the first call's chunk: the last two calls are not listed yet.
  const unlisted = complete.slice(-2);
  await sql`UPDATE billing.invoices SET itemizing = true WHERE id = ${invoiceId}`;
  await sql`DELETE FROM billing.invoice_lines WHERE invoice_id = ${invoiceId} AND position >= ${unlisted[0]!.position}`;
  await sql`UPDATE billing.usage_legs SET invoice_id = NULL WHERE id::text IN ${sql(unlisted.map((line) => line.source_ref))}`;

  const { items } = await collection.list(businessId, 10, 0);
  expect(items.map((invoice) => invoice.id)).not.toContain(invoiceId);
  await expect(collection.get(businessId, invoiceId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(collection.items(businessId, invoiceId, 10)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(collection.collect(businessId, invoiceId)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  // This call ended before the closed period's boundary but was not rated in time for it.
  const late = await insertUsageLeg();
  await usageService(db).recover();
  expect(await sql`SELECT rating_status FROM billing.usage_legs WHERE id = ${late}`).toEqual([
    { rating_status: "pending" },
  ]);

  const release = await holdAccount();
  try {
    await withLockTimeout((impatient) =>
      createCycleService(impatient, invoiceService(impatient), async () => false, {
        chunk: 1,
      }).itemize(),
    );
  } finally {
    await release();
  }
  expect(
    await sql`SELECT * FROM billing.invoice_lines WHERE invoice_id = ${invoiceId} ORDER BY position`,
  ).toEqual(complete);
  expect((await collection.get(businessId, invoiceId)).invoice.id).toBe(invoiceId);
  await sql`UPDATE billing.usage_legs SET next_rating_at = now() WHERE id = ${late}`;
  await usageService(db).recover();
  expect(
    await sql`SELECT rating_status, invoice_id FROM billing.usage_legs WHERE id = ${late}`,
  ).toEqual([{ rating_status: "rated", invoice_id: null }]);
});

test("included US minutes survive rating before the renewal scan", async () => {
  const db = drizzle(sql);
  await shiftPeriod(7);
  const id = await insertUsageLeg();
  await usageService(db).recover();
  expect(await sql`SELECT rating_status FROM billing.usage_legs WHERE id = ${id}`).toEqual([
    { rating_status: "pending" },
  ]);
  await cycleService(db, invoiceService(db)).recover();
  await sql`UPDATE billing.usage_legs SET next_rating_at = now() WHERE id = ${id}`;
  await usageService(db).recover();
  const actual =
    await sql`SELECT charge_cents, included_seconds FROM billing.usage_legs WHERE rating_status = 'rated' AND id = ${id}`;
  expect(actual).toEqual([{ charge_cents: "0", included_seconds: 30 }]);
});

test.each(["current", "retired"] as const)(
  "an unpaid %s renewal grants 250 US minutes and bills only excess usage",
  async (state) => {
    const db = drizzle(sql);
    const { invoiceId, planId } = await unpaidRenewal();
    const collection = invoiceService(db);
    const subscriptions = subscriptionService(db, collection);
    const plan = await subscriptions.get(businessId, planId);
    const usage = usageService(db);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(new Date(plan.periodStart).getTime() + 12 * 3_600_000));
      const first = await insertUsageLeg(false, 249 * 60);
      const second = await insertUsageLeg(false, 2 * 60);
      if (state === "retired") {
        vi.setSystemTime(new Date(new Date(plan.periodEnd).getTime() + 3_600_000));
        await cycleService(db, collection).recover();
        expect((await subscriptions.get(businessId, planId)).status).toBe("ended");
      }
      await usage.recover();
      expect(
        await sql`SELECT rating_status FROM billing.usage_legs WHERE id IN (${first}, ${second})`,
      ).toEqual([{ rating_status: "rated" }, { rating_status: "rated" }]);
      expect(
        await sql`SELECT sum(included_seconds)::int AS included, sum(charged_seconds)::int AS charged, sum(charge_cents)::text AS charge FROM billing.usage_legs WHERE rating_status = 'rated' AND business_id = ${businessId}`,
      ).toEqual([{ included: 15_000, charged: 60, charge: "1.99998" }]);
      expect((await collection.get(businessId, invoiceId)).invoice.status).toBe("open");
      const before =
        await sql`SELECT id, included_seconds, charged_seconds, charge_cents FROM billing.usage_legs WHERE rating_status = 'rated' AND business_id = ${businessId} ORDER BY id`;
      if (state === "current") {
        vi.setSystemTime(new Date(plan.periodEnd));
        await cycleService(db, collection).recover();
        const [account] =
          await sql`SELECT next_billing_at FROM billing.accounts WHERE business_id = ${businessId}`;
        expect(new Date(account!.next_billing_at).getTime()).toBeGreaterThan(Date.now());
        expect(
          await sql`SELECT count(*)::int AS n FROM billing.usage_legs WHERE rating_status = 'rated' AND business_id = ${businessId} AND invoice_id IS NOT NULL`,
        ).toEqual([{ n: 2 }]);
      }
      stripe.declinedMethods.clear();
      expect((await collection.collect(businessId, invoiceId)).invoice.status).toBe("paid");
      await usage.recover();
      expect(
        await sql`SELECT id, included_seconds, charged_seconds, charge_cents FROM billing.usage_legs WHERE rating_status = 'rated' AND business_id = ${businessId} ORDER BY id`,
      ).toEqual(before);
      expect(
        await sql`SELECT included_seconds, used_seconds FROM billing.usage_periods WHERE business_id = ${businessId}`,
      ).toEqual([{ included_seconds: 15_000, used_seconds: 15_000 }]);
    } finally {
      vi.useRealTimers();
    }
  },
);

test.each([
  ["+18005550999", "1.25"],
  ["+448001234567", "2.5"],
])(
  "incoming toll-free usage for %s records its carrier cost through an unpaid renewal",
  async (number, cost) => {
    const db = drizzle(sql);
    const collection = invoiceService(db);
    const subscriptions = subscriptionService(db, collection);
    const purchaseId = randomUUID();
    await subscriptions.purchase({
      businessId,
      requestId: purchaseId,
      product: "toll_free_number",
      quantity: 1,
      resourceRef: number,
    });
    await subscriptions.activateNumber(businessId, purchaseId, number);
    await shiftPeriod(7);
    const [account] = await sql`SELECT payment_method_id FROM billing.accounts`;
    stripe.declinedMethods.add(account!.payment_method_id);
    await cycleService(db, collection).recover();
    const id = await insertUsageLeg(true, 30, number);
    await usageService(db).recover();
    expect(
      await sql`SELECT charge_cents, cost_cents FROM billing.usage_legs WHERE rating_status = 'rated' AND id = ${id}`,
    ).toEqual([{ charge_cents: "2.6", cost_cents: cost }]);
    stripe.declinedMethods.clear();
    const [cycle] =
      await sql`SELECT invoice_id FROM billing.billing_cycles WHERE business_id = ${businessId}`;
    expect((await collection.collect(businessId, cycle!.invoice_id)).invoice.status).toBe("paid");
    await usageService(db).recover();
    const actual =
      await sql`SELECT rating_status, rating_error FROM billing.usage_legs WHERE id = ${id}`;
    expect(actual[0]?.rating_status).toBe("rated");
  },
);

test("an answered toll-free call is charged once, on the caller's leg and not the rung one", async () => {
  const db = drizzle(sql);
  const number = "+18005550999";
  const purchaseId = randomUUID();
  await subscriptionService(db, invoiceService(db)).purchase({
    businessId,
    requestId: purchaseId,
    product: "toll_free_number",
    quantity: 1,
    resourceRef: number,
  });
  await subscriptionService(db, invoiceService(db)).activateNumber(businessId, purchaseId, number);
  const caller = await insertUsageLeg(true, 60, number);
  const rung = await insertUsageLeg(true, 60, number, caller);
  await usageService(db).recover();
  // The rung leg rates free, so billing drops it once its rated event is out.
  expect(
    await sql`SELECT id, kind, charge_cents FROM billing.usage_legs WHERE business_id = ${businessId}`,
  ).toEqual([{ id: caller, kind: "toll_free_in", charge_cents: "5.2" }]);
  expect(
    await sql`SELECT payload->>'chargeCents' AS charge FROM billing.outbox WHERE type = 'call.leg.rated' AND payload->>'usageId' = ${rung}`,
  ).toEqual([{ charge: "0" }]);
});

test("included minutes work when renewal runs first", async () => {
  const db = drizzle(sql);
  await shiftPeriod(7);
  await cycleService(db, invoiceService(db)).recover();
  expect(
    await sql`SELECT count(*)::int AS n FROM billing.invoices WHERE business_id = ${businessId} AND status = 'open'`,
  ).toEqual([{ n: 0 }]);
  const id = await insertUsageLeg();
  await usageService(db).recover();
  expect(
    await sql`SELECT charge_cents, included_seconds FROM billing.usage_legs WHERE rating_status = 'rated' AND id = ${id}`,
  ).toEqual([{ charge_cents: "0", included_seconds: 30 }]);
});

test.each([
  [false, 0],
  [false, 300 * 60],
  [true, 300 * 60],
] as const)(
  "departure cancels every renewal and collects final usage within a day: event received=%s, seconds=%s",
  async (eventReceived, seconds) => {
    const db = drizzle(sql);
    const collection = invoiceService(db);
    const subscriptions = subscriptionService(db, collection);
    for (const product of [
      "extension",
      "call_recording",
      "international_calling",
      "local_number",
    ] as const) {
      const purchase = await subscriptions.purchase({
        businessId,
        requestId: randomUUID(),
        product,
        quantity: 1,
        resourceRef: product === "local_number" ? "+12015550999" : null,
      });
      if (product === "local_number")
        await subscriptions.activateNumber(businessId, purchase.subscription.id, "+12015550999");
    }
    if (eventReceived) {
      const before = await subscriptions.entitlements(businessId);
      await db.transaction((tx) => cancelSubscriptions(tx, businessId));
      await db.transaction((tx) => cancelSubscriptions(tx, businessId));
      expect(await subscriptions.entitlements(businessId)).toEqual(before);
    }
    await shiftPeriod(7);
    const [account] = await sql`SELECT next_billing_at FROM billing.accounts`;
    const boundary = new Date(account!.next_billing_at);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(boundary.getTime() - 3_600_000));
      const legId = await insertUsageLeg(false, seconds);
      await usageService(db).recover();
      vi.setSystemTime(new Date(boundary.getTime() + 3_600_000));
      const cycles = createCycleService(db, collection, async () => !eventReceived);
      await cycles.recover();
      await cycles.recover();
      expect(
        await sql`SELECT total_cents, status, paid_at < ${boundary.toISOString()}::timestamptz + interval '1 day' AS within_day FROM billing.invoices WHERE kind = 'renewal'`,
      ).toEqual([{ total_cents: seconds ? 99 : 0, status: "paid", within_day: true }]);
      expect(
        await sql`SELECT renew, retired_at IS NOT NULL AS retired FROM billing.subscription_items`,
      ).toEqual(Array.from({ length: 5 }, () => ({ renew: false, retired: true })));
      // An unanswered leg rates free and leaves billing; an answered one is billed.
      expect(
        await sql`SELECT invoice_id IS NOT NULL AS billed FROM billing.usage_legs WHERE rating_status = 'rated' AND id = ${legId}`,
      ).toEqual(seconds ? [{ billed: true }] : []);
    } finally {
      vi.useRealTimers();
    }
  },
);

test("a failed departure lookup leaves the period unclosed instead of charging a renewal", async () => {
  await shiftPeriod(7);
  const db = drizzle(sql);
  const before = await sql`SELECT next_billing_at FROM billing.accounts`;
  const cycles = createCycleService(db, invoiceService(db), async () => {
    throw new Error("PBX unavailable");
  });
  await cycles.recover();
  expect(await sql`SELECT next_billing_at FROM billing.accounts`).toEqual(before);
  expect(await sql`SELECT count(*)::int AS n FROM billing.billing_cycles`).toEqual([{ n: 0 }]);
});

test("the period close asks PBX without holding a transaction or the account lock", async () => {
  await shiftPeriod(7);
  const db = drizzle(sql);
  let asked = 0;
  const cycles = createCycleService(db, invoiceService(db), async (id) => {
    asked++;
    // Fails with 55P03 if the close still held the account row.
    await sql.begin(
      (tx) => tx`SELECT 1 FROM billing.accounts WHERE business_id = ${id} FOR UPDATE NOWAIT`,
    );
    const [open] =
      await sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`;
    expect(open).toEqual({ n: 0 });
    return false;
  });
  await cycles.recover();
  expect(asked).toBe(1);
  expect(await sql`SELECT count(*)::int AS n FROM billing.billing_cycles`).toEqual([{ n: 1 }]);
});

test.each([false, true])(
  "incoming usage requires a fulfilled number: purchased=%s",
  async (purchased) => {
    const db = drizzle(sql);
    if (purchased)
      await subscriptionService(db, invoiceService(db)).purchase({
        businessId,
        requestId: randomUUID(),
        product: "toll_free_number",
        quantity: 1,
        resourceRef: "+18005550999",
      });
    const id = await insertUsageLeg(true);
    await usageService(db).recover();
    expect(await sql`SELECT rating_status FROM billing.usage_legs WHERE id = ${id}`).toEqual([
      { rating_status: "needs_review" },
    ]);
    expect(
      await sql`SELECT count(*)::int AS n FROM billing.usage_legs WHERE rating_status = 'rated' AND id = ${id}`,
    ).toEqual([{ n: 0 }]);
  },
);

test("purchase recovery reconciles a lost successful confirmation without another charge", async () => {
  const db = drizzle(sql);
  const requestId = randomUUID();
  stripe.faults.dropConfirmationResponses = true;
  try {
    await expect(
      subscriptionService(db, invoiceService(db)).purchase({
        businessId,
        requestId,
        product: "call_recording",
        quantity: 1,
        resourceRef: null,
      }),
    ).rejects.toBeDefined();
  } finally {
    stripe.faults.dropConfirmationResponses = false;
  }
  const intent = [...stripe.payments.values()].find((p) => p.metadata.invoice_id === requestId)!;
  expect(intent.status).toBe("succeeded");
  expect(stripe.charged.has(intent.id)).toBe(true);
  const charges = stripe.charged.size;
  const restarted = invoiceService(db);
  const cycles = cycleService(db, restarted);
  await cycles.recover();
  await cycles.recover();
  expect((await restarted.get(businessId, requestId)).invoice.status).toBe("paid");
  expect((await subscriptionService(db, restarted).get(businessId, requestId)).status).toBe(
    "active",
  );
  expect(stripe.charged.size).toBe(charges);
});

test.each(["processing", "requires_action"] as const)(
  "purchase recovery observes a %s payment completing without browser follow-up",
  async (status) => {
    const db = drizzle(sql);
    const requestId = randomUUID();
    const [account] = await sql`SELECT payment_method_id FROM billing.accounts`;
    const methods = status === "processing" ? stripe.processingMethods : stripe.actionMethods;
    methods.add(account!.payment_method_id);
    try {
      const result = await subscriptionService(db, invoiceService(db)).purchase({
        businessId,
        requestId,
        product: "extension",
        quantity: 1,
        resourceRef: null,
      });
      expect(result.subscription.status).toBe("pending_payment");
      expect(result.billing.attempts[0]?.status).toBe(
        status === "processing" ? "pending" : "requires_action",
      );
      await cycleService(db, invoiceService(db)).recover();
      expect((await invoiceService(db).get(businessId, requestId)).invoice.status).toBe("open");
      const intent = [...stripe.payments.values()].find(
        (p) => p.metadata.invoice_id === requestId,
      )!;
      intent.status = "succeeded";
      intent.amount_received = intent.amount;
      stripe.charged.add(intent.id);
      const charges = stripe.charged.size;
      await cycleService(db, invoiceService(db)).recover();
      await cycleService(db, invoiceService(db)).recover();
      expect((await invoiceService(db).get(businessId, requestId)).invoice.status).toBe("paid");
      expect(
        (await subscriptionService(db, invoiceService(db)).entitlements(businessId)).extensionLimit,
      ).toBe(6);
      expect(stripe.charged.size).toBe(charges);
    } finally {
      methods.clear();
    }
  },
);

test("purchase recovery stops checking card authentication after an hour", async () => {
  const db = drizzle(sql);
  const requestId = randomUUID();
  const [account] = await sql`SELECT payment_method_id FROM billing.accounts`;
  stripe.actionMethods.add(account!.payment_method_id);
  try {
    await subscriptionService(db, invoiceService(db)).purchase({
      businessId,
      requestId,
      product: "extension",
      quantity: 1,
      resourceRef: null,
    });
    await sql`UPDATE billing.payment_attempts SET created_at = now() - interval '61 minutes' WHERE invoice_id = ${requestId}`;
    const intent = [...stripe.payments.values()].find((p) => p.metadata.invoice_id === requestId)!;
    intent.status = "succeeded";
    intent.amount_received = intent.amount;
    await cycleService(db, invoiceService(db)).recover();
    expect((await invoiceService(db).get(businessId, requestId)).invoice.status).toBe("open");
    intent.status = "requires_action";
    expect(
      (await invoiceService(db).collect(businessId, requestId, { authenticate: true })).nextAction,
    ).toBeDefined();
    intent.status = "succeeded";
    await cycleService(db, invoiceService(db)).recover();
    expect((await invoiceService(db).get(businessId, requestId)).invoice.status).toBe("paid");
  } finally {
    stripe.actionMethods.clear();
  }
});

test("a late renewal authentication is picked up without the browser callback", async () => {
  const db = drizzle(sql);
  const { invoiceId } = await unpaidRenewal();
  const [account] = await sql`SELECT payment_method_id FROM billing.accounts`;
  stripe.declinedMethods.clear();
  stripe.actionMethods.add(account!.payment_method_id);
  try {
    await sql`UPDATE billing.billing_cycles SET next_attempt_at = now() WHERE invoice_id = ${invoiceId}`;
    await cycleService(db, invoiceService(db)).recover();
    expect((await invoiceService(db).get(businessId, invoiceId)).attempts[0]?.status).toBe(
      "requires_action",
    );
    await sql`UPDATE billing.payment_attempts SET created_at = now() - interval '2 days' WHERE invoice_id = ${invoiceId}`;
    await sql`UPDATE billing.invoices SET created_at = now() - interval '2 days' WHERE id = ${invoiceId}`;
    await sql`UPDATE billing.billing_cycles SET next_attempt_at = now() WHERE invoice_id = ${invoiceId}`;
    await cycleService(db, invoiceService(db)).recover();
    expect(
      await sql`SELECT next_attempt_at > now() + interval '1 hour' AS later FROM billing.billing_cycles WHERE invoice_id = ${invoiceId}`,
    ).toEqual([{ later: true }]);
    expect(
      (await invoiceService(db).collect(businessId, invoiceId, { authenticate: true })).nextAction,
    ).toBeDefined();
    const intent = [...stripe.payments.values()].find(
      (p) => p.metadata.invoice_id === invoiceId && p.status === "requires_action",
    )!;
    intent.status = "succeeded";
    intent.amount_received = intent.amount;
    stripe.charged.add(intent.id);
    await cycleService(db, invoiceService(db)).recover();
    expect((await invoiceService(db).get(businessId, invoiceId)).invoice.status).toBe("paid");
  } finally {
    stripe.actionMethods.clear();
  }
});

test.each(["extension", "local_number"] as const)(
  "purchase recovery leaves declined %s payments alone",
  async (product) => {
    const db = drizzle(sql);
    const requestId = randomUUID();
    const [account] = await sql`SELECT payment_method_id FROM billing.accounts`;
    stripe.declinedMethods.add(account!.payment_method_id);
    const result = await subscriptionService(db, invoiceService(db)).purchase({
      businessId,
      requestId,
      product,
      quantity: 1,
      resourceRef: product === "local_number" ? "+16315550999" : null,
    });
    expect(result.billing.attempts[0]?.status).toBe("failed");
    stripe.declinedMethods.clear();
    await cycleService(db, invoiceService(db)).recover();
    expect((await invoiceService(db).get(businessId, requestId)).attempts).toEqual(
      result.billing.attempts,
    );
  },
);

test("a purchase check matches purchase eligibility without recording anything", async () => {
  const db = drizzle(sql);
  const subscriptions = subscriptionService(db, invoiceService(db));
  const input = {
    businessId,
    requestId: randomUUID(),
    product: "local_number" as const,
    quantity: 1,
    resourceRef: "+16315550999",
  };
  const invoices = await sql`SELECT id FROM billing.invoices`;
  await subscriptions.check(input);
  const [plan] =
    await sql`SELECT id FROM billing.subscription_items WHERE product = 'plan' AND business_id = ${businessId}`;
  await subscriptions.update(businessId, plan!.id, false);
  await expect(subscriptions.check(input)).rejects.toThrow(
    "An active renewing base plan is required",
  );
  expect(await sql`SELECT id FROM billing.invoices`).toEqual(invoices);
});

test("a purchase check refuses a reused request ID and a pending renewal before anything is ordered", async () => {
  const db = drizzle(sql);
  const subscriptions = subscriptionService(db, invoiceService(db));
  const extension = {
    businessId,
    requestId: randomUUID(),
    product: "extension" as const,
    quantity: 1,
    resourceRef: null,
  };
  await subscriptions.purchase(extension);
  // The same request ID cannot be reused for a number; an exact replay still passes.
  const number = { ...extension, product: "local_number" as const, resourceRef: "+16315550999" };
  await expect(subscriptions.check(number)).rejects.toMatchObject({
    code: "CONFLICT",
    message: "Purchase request ID has different input",
  });
  await expect(subscriptions.check(extension)).resolves.toBeUndefined();
  await sql`UPDATE billing.accounts SET next_billing_at = now() - interval '1 minute' WHERE business_id = ${businessId}`;
  await expect(subscriptions.check({ ...number, requestId: randomUUID() })).rejects.toMatchObject({
    code: "SERVICE_UNAVAILABLE",
    message: "Billing period renewal is pending; retry shortly",
  });
});

test("purchase recovery settles a processing number payment", async () => {
  const db = drizzle(sql);
  const requestId = randomUUID();
  const [account] = await sql`SELECT payment_method_id FROM billing.accounts`;
  stripe.processingMethods.add(account!.payment_method_id);
  try {
    await subscriptionService(db, invoiceService(db)).purchase({
      businessId,
      requestId,
      product: "local_number",
      quantity: 1,
      resourceRef: "+16315550999",
    });
    const intent = [...stripe.payments.values()].find((p) => p.metadata.invoice_id === requestId)!;
    intent.status = "succeeded";
    intent.amount_received = intent.amount;
    await invoiceService(db).recoverPurchases();
    expect((await invoiceService(db).get(businessId, requestId)).invoice.status).toBe("paid");
  } finally {
    stripe.processingMethods.clear();
  }
});

test.each(["deferred", "carried_forward"] as const)(
  "a %s plan reactivation restores account coverage",
  async (invoiceStatus) => {
    const db = drizzle(sql);
    const collection = invoiceService(db);
    const subscriptions = subscriptionService(db, collection);
    const [account] =
      await sql`SELECT next_billing_at FROM billing.accounts WHERE business_id = ${businessId}`;
    const [plan] =
      await sql`SELECT id FROM billing.subscription_items WHERE business_id = ${businessId} AND product = 'plan'`;
    await subscriptions.update(businessId, plan!.id, false);
    await shiftPeriod(7);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(new Date(account!.next_billing_at).getTime() - 30 * 60_000));
    try {
      await cycleService(db, collection).recover();
      const policy = billingPolicyService(db);
      await policy.recover();
      expect(await sql`SELECT status FROM billing.accounts`).toEqual([{ status: "past_due" }]);
      const result = await subscriptions.purchase({
        businessId,
        requestId: randomUUID(),
        product: "plan",
        quantity: 1,
        resourceRef: null,
      });
      expect(result.billing.invoice.status).toBe("deferred");
      expect(result.subscription.status).toBe("active");
      if (invoiceStatus === "carried_forward") {
        const purchaseId = randomUUID();
        const purchase = await collection.create({
          businessId,
          requestId: purchaseId,
          kind: "purchase",
          items: [{ description: "Another purchase", amountCents: "100", sourceRef: null }],
        });
        expect(purchase.items).toHaveLength(1);
        expect((await collection.collect(businessId, purchaseId)).invoice.status).toBe("paid");
        const renewalId = randomUUID();
        const renewal = await collection.create({
          businessId,
          requestId: renewalId,
          kind: "renewal",
          periodStart: new Date().toISOString(),
          items: [{ description: "Renewal", amountCents: "100", sourceRef: null }],
        });
        expect(renewal.items).toContainEqual(
          expect.objectContaining({ sourceInvoiceId: result.subscription.invoiceId }),
        );
        expect((await collection.collect(businessId, renewalId)).invoice.status).toBe("paid");
      }
      expect((await collection.get(businessId, result.subscription.invoiceId)).invoice.status).toBe(
        invoiceStatus,
      );
      await policy.recover();
      const billing = new Billing(
        db,
        createGateway(origin, "integration-only-stripe-key"),
        "pk_fixture",
        async () => ({ timezone: "America/New_York" }),
      );
      expect(await billing.accountStatus(businessId)).toBe("active");
      expect(await sql`SELECT status, policy_published FROM billing.accounts`).toEqual([
        { status: "active", policy_published: true },
      ]);
      const id = await insertUsageLeg();
      await usageService(db).recover();
      expect(
        await sql`SELECT charge_cents, included_seconds FROM billing.usage_legs WHERE rating_status = 'rated' AND id = ${id}`,
      ).toEqual([{ charge_cents: "0", included_seconds: 30 }]);
    } finally {
      vi.useRealTimers();
    }
  },
);

test.each(["failed", "processing"] as const)(
  "expired plan purchases stop blocking usage only after a definitive %s payment result",
  async (payment) => {
    const db = drizzle(sql);
    const collection = invoiceService(db);
    const subscriptions = subscriptionService(db, collection);
    const [plan] =
      await sql`SELECT id FROM billing.subscription_items WHERE business_id = ${businessId} AND product = 'plan'`;
    await subscriptions.update(businessId, plan!.id, false);
    await shiftPeriod(7);
    await cycleService(db, collection).recover();
    const [account] =
      await sql`SELECT payment_method_id FROM billing.accounts WHERE business_id = ${businessId}`;
    const methods = payment === "failed" ? stripe.declinedMethods : stripe.processingMethods;
    methods.add(account!.payment_method_id);
    try {
      const requestId = randomUUID();
      const purchase = await subscriptions.purchase({
        businessId,
        requestId,
        product: "plan",
        quantity: 1,
        resourceRef: null,
      });
      const id = await insertUsageLeg();
      const usage = usageService(db);
      await usage.recover();
      expect(
        await sql`SELECT rating_status, rating_error FROM billing.usage_legs WHERE id = ${id}`,
      ).toEqual([{ rating_status: "pending", rating_error: "Waiting for plan payment" }]);
      methods.clear();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(new Date(purchase.subscription.periodEnd).getTime() + 7_200_000));
      await cycleService(db, collection).recover();
      await sql`UPDATE billing.usage_legs SET next_rating_at = now() WHERE id = ${id}`;
      await usage.recover();
      if (payment === "processing") {
        expect(await sql`SELECT rating_status FROM billing.usage_legs WHERE id = ${id}`).toEqual([
          { rating_status: "pending" },
        ]);
        const intent = [...stripe.payments.values()].find(
          (p) => p.metadata.invoice_id === requestId,
        )!;
        intent.status = "succeeded";
        intent.amount_received = intent.amount;
        await collection.collect(businessId, requestId);
        await sql`UPDATE billing.usage_legs SET next_rating_at = now() WHERE id = ${id}`;
        await usage.recover();
      } else {
        await expect(collection.collect(businessId, requestId)).rejects.toMatchObject({
          code: "CONFLICT",
        });
        const next = await subscriptions.purchase({
          businessId,
          requestId: randomUUID(),
          product: "plan",
          quantity: 1,
          resourceRef: null,
        });
        expect(next.subscription.status).toBe("active");
      }
      expect(await sql`SELECT rating_status FROM billing.usage_legs WHERE id = ${id}`).toEqual([
        { rating_status: "rated" },
      ]);
      expect(
        await sql`SELECT included_seconds, charged_seconds FROM billing.usage_legs WHERE rating_status = 'rated' AND id = ${id}`,
      ).toEqual([
        {
          included_seconds: payment === "failed" ? 0 : 30,
          charged_seconds: payment === "failed" ? 30 : 0,
        },
      ]);
    } finally {
      methods.clear();
      vi.useRealTimers();
    }
  },
);

test("an unpaid purchase invoice does not block a past-due plan repurchase", async () => {
  const db = drizzle(sql);
  const collection = invoiceService(db);
  const subscriptions = subscriptionService(db, collection);
  const unpaid = randomUUID();
  await collection.create({
    businessId,
    requestId: unpaid,
    kind: "purchase",
    items: [{ description: "Declined purchase", amountCents: "100", sourceRef: null }],
  });
  const [account] =
    await sql`SELECT next_billing_at FROM billing.accounts WHERE business_id = ${businessId}`;
  const [plan] =
    await sql`SELECT id FROM billing.subscription_items WHERE business_id = ${businessId} AND product = 'plan'`;
  await subscriptions.update(businessId, plan!.id, false);
  await shiftPeriod(7);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(new Date(account!.next_billing_at).getTime() - 30 * 60_000));
  try {
    await cycleService(db, collection).recover();
    await billingPolicyService(db).recover();
    expect(await sql`SELECT status FROM billing.accounts`).toEqual([{ status: "past_due" }]);
    expect((await collection.get(businessId, unpaid)).invoice.status).toBe("open");
    const result = await subscriptions.purchase({
      businessId,
      requestId: randomUUID(),
      product: "plan",
      quantity: 1,
      resourceRef: null,
    });
    expect(result.subscription.status).toBe("active");
  } finally {
    vi.useRealTimers();
  }
});

test("a usage leg due by the database clock is rated within the same millisecond", async () => {
  const id = await insertUsageLeg();
  const at = new Date();
  await sql`UPDATE billing.usage_legs SET next_rating_at = ${at.toISOString()}::timestamptz + interval '500 microseconds' WHERE id = ${id}`;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
  try {
    await usageService(drizzle(sql)).recover();
  } finally {
    vi.useRealTimers();
  }
  expect(await sql`SELECT rating_status FROM billing.usage_legs WHERE id = ${id}`).toEqual([
    { rating_status: "rated" },
  ]);
});

test("deferred and carried-forward add-ons match published recording and international rights", async () => {
  const db = drizzle(sql);
  const collection = invoiceService(db);
  const subscriptions = subscriptionService(db, collection);
  const [account] =
    await sql`SELECT next_billing_at FROM billing.accounts WHERE business_id=${businessId}`;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(new Date(account!.next_billing_at).getTime() - 24 * 3600000));
  try {
    const ids = [];
    for (const product of ["call_recording", "international_calling"] as const) {
      const result = await subscriptions.purchase({
        businessId,
        requestId: randomUUID(),
        product,
        quantity: 1,
        resourceRef: null,
      });
      expect(result.billing.invoice.status).toBe("deferred");
      ids.push(result.billing.invoice.id);
    }
    for (const status of ["deferred", "carried_forward"]) {
      if (status === "carried_forward")
        await collection.create({
          businessId,
          requestId: randomUUID(),
          kind: "renewal",
          items: [{ description: "Carry balances", amountCents: "100", sourceRef: null }],
        });
      for (const id of ids)
        expect((await collection.get(businessId, id)).invoice.status).toBe(status);
      const rights = await subscriptions.entitlements(businessId);
      expect(rights).toMatchObject({ callRecording: true, internationalCalling: true });
      await billingPolicyService(db).refresh(businessId);
      expect(
        await sql`SELECT recording,international FROM billing.accounts WHERE business_id=${businessId}`,
      ).toEqual([{ recording: true, international: true }]);
    }
  } finally {
    vi.useRealTimers();
  }
});

test("forecast matches future invoices and excludes canceled or unfulfilled products", async () => {
  const db = drizzle(sql);
  const collection = invoiceService(db);
  const subscriptions = subscriptionService(db, collection);
  await subscriptions.purchase({
    businessId,
    requestId: randomUUID(),
    product: "extension",
    quantity: 2,
    resourceRef: null,
  });
  const canceled = await subscriptions.purchase({
    businessId,
    requestId: randomUUID(),
    product: "call_recording",
    quantity: 1,
    resourceRef: null,
  });
  await subscriptions.update(businessId, canceled.subscription.id, false);
  await subscriptions.purchase({
    businessId,
    requestId: randomUUID(),
    product: "local_number",
    quantity: 1,
    resourceRef: "+12015550999",
  });
  const forecast = await revenueForecast(db, 28);
  const projected = forecast.days.filter((day) => day.recurringCents !== "0");
  expect(projected.length).toBeGreaterThanOrEqual(2);
  expect(projected.every((day) => day.recurringCents === "1297")).toBe(true);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    for (const expected of projected.slice(0, 2)) {
      const [account] =
        await sql`SELECT next_billing_at FROM billing.accounts WHERE business_id = ${businessId}`;
      vi.setSystemTime(new Date(account!.next_billing_at));
      await cycleService(db, collection).recover();
      const [cycle] =
        await sql`SELECT invoice_id FROM billing.billing_cycles WHERE business_id = ${businessId} ORDER BY period_start DESC LIMIT 1`;
      const actual = (await collection.get(businessId, cycle!.invoice_id)).invoice;
      expect(actual.amountCents).toBe(expected.expectedChargeCents);
      expect(
        Temporal.Instant.from(actual.periodStart)
          .toZonedDateTimeISO("America/New_York")
          .toPlainDate()
          .toString(),
      ).toBe(expected.date);
    }
  } finally {
    vi.useRealTimers();
  }
});

test("forecast carries small balances until an actual invoice can be charged", async () => {
  const db = drizzle(sql);
  const collection = invoiceService(db);
  await sql`UPDATE billing.subscription_items SET unit_price = 0.20, included_us_minutes = 0 WHERE business_id = ${businessId} AND product = 'plan'`;
  await collection.create({
    businessId,
    requestId: randomUUID(),
    kind: "purchase",
    items: [{ description: "Small balance", amountCents: "20", sourceRef: null }],
  });
  await insertUsageLeg(false, 30);
  await usageService(db).recover();
  const forecast = await revenueForecast(db, 28);
  const scheduled = forecast.days.filter((day) => day.recurringCents !== "0");
  expect(scheduled[0]).toMatchObject({
    recurringCents: "20",
    knownUsageCents: "0.99999",
    deferredCents: "20",
    expectedChargeCents: "0",
  });
  expect(scheduled[1]).toMatchObject({
    recurringCents: "20",
    knownUsageCents: "0",
    expectedChargeCents: "60",
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    for (let i = 0; i < 2; i++) {
      const [account] =
        await sql`SELECT next_billing_at FROM billing.accounts WHERE business_id = ${businessId}`;
      vi.setSystemTime(new Date(account!.next_billing_at));
      await cycleService(db, collection).recover();
    }
    const [cycle] =
      await sql`SELECT invoice_id FROM billing.billing_cycles WHERE business_id = ${businessId} ORDER BY period_start DESC LIMIT 1`;
    expect((await collection.get(businessId, cycle!.invoice_id)).invoice).toMatchObject({
      amountCents: "60",
      status: "paid",
    });
  } finally {
    vi.useRealTimers();
  }
});

test("forecast keeps unpaid invoices separate and stops projecting unpaid plan renewals", async () => {
  await unpaidRenewal();
  const forecast = await revenueForecast(drizzle(sql), 28);
  expect(forecast.outstandingCents).toBe("899");
  expect(forecast.days.every((day) => day.expectedChargeCents === "0")).toBe(true);
});

const prepaid = { topUpPer10Extensions: "20", topUpBelow: "5" };

test("prepaid usage is topped up, deducted as calls end, and itemized at zero on the renewal", async () => {
  const db = drizzle(sql);
  const collection = invoiceService(db);
  const usage = usageService(db);
  const credit = creditService(db, collection, async () => ({ departed: false, extensions: 12 }));
  const live = await currentPrices(db);
  await sql`UPDATE billing.subscription_items SET included_us_minutes = 0 WHERE business_id = ${businessId} AND product = 'plan'`;
  await shiftPeriod(7);
  const [account] = await sql`SELECT next_billing_at, payment_method_id FROM billing.accounts`;
  const boundary = new Date(account!.next_billing_at).getTime();
  const balance = async () =>
    (await sql`SELECT credit_cents FROM billing.accounts`)[0]!.credit_cents as string;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(boundary - 3_600_000));
    const postpaid = await insertUsageLeg(false, 30);
    await usage.recover();
    await savePrices(db, live.version, { ...live.prices, prepaid }, "test");
    // Rated legs keep their invoiced charge; calls answered after this date are prepaid.
    await sql`UPDATE billing.price_lists SET created_at = ${new Date(boundary - 3 * 86_400_000).toISOString()} WHERE version = ${live.version + 1}`;

    // 12 extensions round up to two top-ups per 10 extensions.
    await credit.recover();
    await credit.recover();
    const [topUp] =
      await sql`SELECT id, total_cents, credit_cents, status FROM billing.invoices WHERE kind = 'top_up'`;
    expect(topUp).toMatchObject({ total_cents: 4000, credit_cents: "4000", status: "open" });
    await createCycleService(db, collection, async () => false).recover();
    expect(await balance()).toBe("4000");

    vi.setSystemTime(new Date(boundary - 3_000_000));
    const small = await insertUsageLeg(false, 30);
    await usage.recover();
    expect(await balance()).toBe("3999.00001");
    await credit.recover();
    expect(
      await sql`SELECT count(*)::int AS n FROM billing.invoices WHERE kind = 'top_up'`,
    ).toEqual([{ n: 1 }]);

    // Calls continue past zero credit; one unpaid top-up is outstanding at a time.
    vi.setSystemTime(new Date(boundary - 1_000_000));
    const large = await insertUsageLeg(false, 120_000);
    await usage.recover();
    expect(await balance()).toBe("-0.95999");
    stripe.declinedMethods.add(account!.payment_method_id);
    await credit.recover();
    await createCycleService(db, collection, async () => false).recover();
    await credit.recover();
    expect(
      await sql`SELECT status, count(*)::int AS n FROM billing.invoices WHERE kind = 'top_up' GROUP BY status ORDER BY status`,
    ).toEqual([
      { status: "open", n: 1 },
      { status: "paid", n: 1 },
    ]);
    expect(await balance()).toBe("-0.95999");

    vi.setSystemTime(new Date(boundary + 3_600_000));
    stripe.declinedMethods.clear();
    await createCycleService(db, collection, async () => false).recover();
    const [renewal] =
      await sql`SELECT id, total_cents, usage_deducted_cents FROM billing.invoices WHERE kind = 'renewal'`;
    expect(renewal).toMatchObject({ total_cents: 899, usage_deducted_cents: "4000.95999" });
    const lines =
      await sql`SELECT source_ref, amount_cents, description FROM billing.invoice_lines WHERE invoice_id = ${renewal!.id} AND source_ref = ANY(${[postpaid, small, large]})`;
    expect(Object.fromEntries(lines.map((line) => [line.source_ref, line.amount_cents]))).toEqual({
      [postpaid]: "0.99999",
      [small]: "0",
      [large]: "0",
    });
    expect(lines.find((line) => line.source_ref === small)?.description).toContain(
      "$0.0099999 deducted from prepaid credit",
    );
    expect(await balance()).toBe("3999.04001");
  } finally {
    vi.useRealTimers();
    await sql`TRUNCATE billing.accounts CASCADE`;
    await sql`DELETE FROM billing.price_lists WHERE version > 1`;
  }
});

test("editing a sale schedule does not change the price of an earlier call", async () => {
  const db = drizzle(sql);
  const live = await currentPrices(db);
  const at = Temporal.Now.zonedDateTimeISO("America/New_York")
    .add({ days: 1 })
    .withPlainTime("10:01");
  const days = [at.dayOfWeek];
  await savePrices(
    db,
    live.version,
    withSale(live.regularPrices, [{ days, start: "10:00", end: "11:00" }]),
    "test",
  );
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(at.epochMilliseconds));
  try {
    await sql`UPDATE billing.subscription_items SET included_us_minutes = 0 WHERE business_id = ${businessId} AND product = 'plan'`;
    const earlier = await insertUsageLeg(false, 30);
    await savePrices(
      db,
      live.version + 1,
      withSale(live.regularPrices, [{ days, start: "12:00", end: "13:00" }]),
      "test",
    );
    await sql`UPDATE billing.price_lists SET created_at = ${at.toInstant().toString()} WHERE version = ${live.version + 2}`;
    await usageService(db).recover();
    expect(
      (await usageService(db).list(businessId, 10, 0)).items.find((item) => item.id === earlier)
        ?.chargeCents,
    ).toBe("0");
    vi.setSystemTime(new Date(at.add({ minutes: 1 }).epochMilliseconds));
    const later = await insertUsageLeg(false, 30);
    await usageService(db).recover();
    expect(
      (await usageService(db).list(businessId, 10, 0)).items.find((item) => item.id === later)
        ?.chargeCents,
    ).toBe("0.99999");
  } finally {
    vi.useRealTimers();
    await sql`TRUNCATE billing.accounts CASCADE`;
    await sql`DELETE FROM billing.price_lists WHERE version > 1`;
  }
});

test("prepaid signup charges one top-up with the plan and prices cannot return to invoiced usage", async () => {
  const db = drizzle(sql);
  const live = await currentPrices(db);
  try {
    const saved = await savePrices(db, live.version, { ...live.prices, prepaid }, "test");
    await expect(savePrices(db, saved.version, live.prices, "test")).rejects.toThrow(
      "cannot be switched back",
    );
    const billing = new Billing(
      db,
      createGateway(origin, "integration-only-stripe-key"),
      "pk_fixture",
      async () => ({ timezone: "America/New_York" }),
    );
    const newcomer = randomUUID();
    const setup = await billing.setup(newcomer);
    stripe.confirm(setup.setupIntentId);
    expect(await billing.complete(newcomer, setup.setupIntentId)).toMatchObject({
      status: "active",
    });
    const [signup] =
      await sql`SELECT id, total_cents, credit_cents FROM billing.invoices WHERE business_id = ${newcomer}`;
    const lines =
      await sql`SELECT description, amount_cents FROM billing.invoice_lines WHERE invoice_id = ${signup!.id} ORDER BY position`;
    expect(lines[1]).toEqual({ description: "Prepaid usage credit", amount_cents: "2000" });
    expect(signup!.total_cents).toBe(new Decimal(lines[0]!.amount_cents).plus("2000").toNumber());
    expect((await billing.account(newcomer)).creditBalanceCents).toBe("2000");
  } finally {
    await sql`TRUNCATE billing.accounts CASCADE`;
    await sql`DELETE FROM billing.price_lists WHERE version > 1`;
  }
});
