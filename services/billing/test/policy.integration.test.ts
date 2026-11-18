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
import { compensationService } from "../src/compensations.ts";
import { cycleService as createCycleService } from "../src/cycles.ts";
import { billingPolicyService } from "../src/policy.ts";
import { usageService } from "../src/usage.ts";
import { usageLegs } from "../src/schema.ts";
import { currentPrices, savePrices } from "../src/prices.ts";
import { subscriptionPrice } from "../src/catalog.ts";
import { Decimal } from "../src/decimal.ts";
import { Temporal } from "temporal-polyfill";
import { revenueForecast } from "../src/forecast.ts";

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
    await savePrices(db, live.version, live.regularPrices, "test", true);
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
      await savePrices(db, live.version + 1, live.regularPrices, "test", false);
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

test("renewals and forecasts use boundary prices while issued invoices keep their amounts", async () => {
  const db = drizzle(sql);
  const collection = invoiceService(db);
  const subscriptions = subscriptionService(db, collection);
  const live = await currentPrices(db);
  const increased = {
    ...live.regularPrices,
    plan: { ...live.regularPrices.plan, price: "9.99" },
    extension: "2.49",
    localNumber: "2.99",
    tollFreeNumber: "3.49",
    internationalCalling: "3",
    callRecording: "2.49",
  };
  try {
    for (const product of [
      "extension",
      "call_recording",
      "international_calling",
      "local_number",
      "toll_free_number",
    ] as const) {
      const number = product === "local_number" || product === "toll_free_number";
      const result = await subscriptions.purchase({
        businessId,
        requestId: randomUUID(),
        product,
        quantity: product === "extension" ? 2 : 1,
        resourceRef: number ? "+18005550999" : null,
      });
      if (number)
        await subscriptions.activateNumber(businessId, result.subscription.id, "+18005550999");
    }
    const original = await subscriptions.list(businessId);
    const originals = await Promise.all(
      original.items.map((item) => collection.get(businessId, item.invoiceId)),
    );
    const boundary = new Date(original.items[0]!.periodEnd);
    await savePrices(db, live.version, increased, "test", true, [
      { days: [1, 2, 3, 4, 5, 6, 7], start: "00:00", end: "24:00" },
    ]);
    await sql`UPDATE billing.price_lists SET created_at = ${boundary.toISOString()} WHERE version = ${live.version + 1}`;
    await savePrices(db, live.version + 1, live.regularPrices, "test");
    await sql`UPDATE billing.price_lists SET created_at = ${boundary.toISOString()}::timestamptz + interval '500 microseconds' WHERE version = ${live.version + 2}`;
    expect((await subscriptions.list(businessId)).items.map((item) => item.unitPrice)).toEqual(
      original.items.map((item) => item.unitPrice),
    );
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(boundary.getTime() + 120_000));
    const forecast = await revenueForecast(db, 14);
    const projected = forecast.days.filter((day) => day.recurringCents !== "0");
    expect(projected.map((day) => day.recurringCents)).toEqual(["2694", "2323"]);
    const [account] =
      await sql`SELECT payment_method_id FROM billing.accounts WHERE business_id = ${businessId}`;
    stripe.declinedMethods.add(account!.payment_method_id);
    for (const [index, prices] of [increased, live.regularPrices].entries()) {
      if (index > 0) {
        const [next] =
          await sql`SELECT next_billing_at FROM billing.accounts WHERE business_id = ${businessId}`;
        vi.setSystemTime(new Date(next!.next_billing_at));
      }
      await cycleService(db, collection).recover();
      const renewed = await subscriptions.list(businessId);
      const invoice = await collection.get(businessId, renewed.items[0]!.invoiceId);
      expect(invoice.invoice).toMatchObject({
        amountCents: projected[index]!.expectedChargeCents,
        status: index === 0 ? "open" : "paid",
      });
      for (const item of renewed.items) {
        const price = subscriptionPrice(prices, item.product);
        expect(item.unitPrice).toBe(price);
        expect(invoice.items.find((line) => line.sourceRef === item.id)?.amountCents).toBe(
          new Decimal(price).times(String(item.quantity)).times("100").toString(),
        );
      }
      stripe.declinedMethods.clear();
      const paid = await collection.collect(businessId, invoice.invoice.id);
      expect(paid.invoice).toMatchObject({
        amountCents: invoice.invoice.amountCents,
        status: "paid",
      });
      expect(
        paid.attempts.every((attempt) => attempt.amountCents === paid.invoice.amountCents),
      ).toBe(true);
    }
    for (const invoice of originals)
      expect(await collection.get(businessId, invoice.invoice.id)).toEqual(invoice);
  } finally {
    vi.useRealTimers();
    await sql`TRUNCATE billing.accounts CASCADE`;
    await sql`DELETE FROM billing.price_lists WHERE version > 1`;
  }
});

test("sale calls consume included minutes and stay free across the sale's end", async () => {
  const db = drizzle(sql);
  const live = await currentPrices(db);
  await savePrices(db, live.version, live.regularPrices, "test", true);
  const end = new Date(
    Temporal.Instant.fromEpochMilliseconds(Date.now())
      .toZonedDateTimeISO("America/New_York")
      .add({ days: 1 })
      .withPlainTime("07:01").epochMilliseconds,
  );
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(end);
  try {
    await insertUsageLeg(false, 14940);
    await usageService(db).recover();
    const id = await insertUsageLeg(false, 120);
    await usageService(db).recover();
    const [charge] =
      await sql`SELECT charge_cents, cost_cents, included_seconds FROM billing.usage_charges WHERE id = ${id}`;
    expect(charge).toMatchObject({ charge_cents: "0", included_seconds: 60 });
    expect(charge!.cost_cents).not.toBe("0");
    expect(await usageService(db).summary(businessId)).toMatchObject({
      usedSeconds: 15000,
      remainingSeconds: 0,
    });
    const normal = await insertUsageLeg(false, 30);
    await usageService(db).recover();
    expect(
      await sql`SELECT included_seconds FROM billing.usage_charges WHERE id = ${normal}`,
    ).toEqual([{ included_seconds: 0 }]);
    expect(await usageService(db).summary(businessId)).toMatchObject({ chargeCents: "1" });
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

test("number compensation durably schedules policy recovery", async () => {
  const id = randomUUID();
  const db = drizzle(sql);
  await subscriptionService(db, invoiceService(db)).purchase({
    businessId,
    requestId: id,
    product: "local_number",
    quantity: 1,
    resourceRef: "+16315550999",
  });
  await billingPolicyService(db).recover();
  expect(await compensationService(db)(businessId, id)).toEqual({ status: "completed" });
  expect(await sql`SELECT policy_published FROM billing.accounts`).toEqual([
    { policy_published: false },
  ]);
  await billingPolicyService(db).recover();
  expect(await sql`SELECT status, policy_published FROM billing.accounts`).toEqual([
    { status: "active", policy_published: true },
  ]);
});
async function shiftPeriod(days: number) {
  await sql`UPDATE billing.accounts SET signed_up_at = signed_up_at - ${days} * interval '1 day', next_billing_at = next_billing_at - ${days} * interval '1 day', paid_through = paid_through - ${days} * interval '1 day' WHERE business_id = ${businessId}`;
  await sql`UPDATE billing.subscription_items SET effective_at = effective_at - ${days} * interval '1 day', period_start = period_start - ${days} * interval '1 day', period_end = period_end - ${days} * interval '1 day' WHERE business_id = ${businessId}`;
  await sql`UPDATE billing.subscription_periods SET period_start = period_start - ${days} * interval '1 day', period_end = period_end - ${days} * interval '1 day' WHERE subscription_id IN (SELECT id FROM billing.subscription_items WHERE business_id = ${businessId})`;
  await sql`UPDATE billing.invoices SET created_at = created_at - ${days} * interval '1 day', period_start = period_start - ${days} * interval '1 day', period_end = period_end - ${days} * interval '1 day' WHERE business_id = ${businessId}`;
}

async function insertUsageLeg(incoming = false, answeredSeconds = 30, did = "+18005550999") {
  const id = randomUUID();
  const endedAt = new Date();
  const leg = {
    source: "freeswitch" as const,
    sourceLegId: id,
    sessionId: id,
    businessId,
    direction: incoming ? ("incoming" as const) : ("outgoing" as const),
    caller: "+12015550100",
    callee: "+12015550101",
    extensionId: null,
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

test("a blocked renewal does not prevent replacing an expired plan", async () => {
  const db = drizzle(sql);
  const collection = invoiceService(db);
  const subscriptions = subscriptionService(db, collection);
  const [plan] =
    await sql`SELECT id FROM billing.subscription_items WHERE product = 'plan' AND business_id = ${businessId}`;
  await subscriptions.update(businessId, plan!.id, false);
  await shiftPeriod(9);
  await cycleService(db, collection).recover();
  const requestId = randomUUID();
  await collection.create({
    businessId,
    requestId,
    kind: "renewal",
    periodStart: new Date().toISOString(),
    items: [{ description: "Renewal awaiting compensation", amountCents: "100", sourceRef: null }],
  });
  await sql`UPDATE billing.invoices SET collection_blocked = true WHERE id = ${requestId}`;
  await billingPolicyService(db).refresh(businessId);
  expect(
    (await sql`SELECT status FROM billing.accounts WHERE business_id = ${businessId}`)[0]!.status,
  ).toBe("past_due");
  expect((await collection.collect(businessId, requestId)).attempts).toHaveLength(0);
  const result = await subscriptions.purchase({
    businessId,
    requestId: randomUUID(),
    product: "plan",
    quantity: 1,
    resourceRef: null,
  });
  expect(result.subscription.status).toBe("active");
  expect((await collection.get(businessId, requestId)).invoice).toMatchObject({
    status: "open",
    collectionBlocked: true,
  });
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

test("inline rating gives up on a locked account and leaves the leg for the scan", async () => {
  const db = drizzle(sql);
  const usage = usageService(db);
  const id = await insertUsageLeg();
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
  try {
    await expect(usage.rate(id, "100ms")).rejects.toMatchObject({ cause: { code: "55P03" } });
  } finally {
    release();
    await holder;
  }
  expect(await sql`SELECT rating_status FROM billing.usage_legs WHERE id = ${id}`).toEqual([
    { rating_status: "pending" },
  ]);
  await usage.recover();
  expect(await sql`SELECT rating_status FROM billing.usage_legs WHERE id = ${id}`).toEqual([
    { rating_status: "rated" },
  ]);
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
    await sql`SELECT charge_cents, included_seconds FROM billing.usage_charges WHERE id = ${id}`;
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
        await sql`SELECT sum(included_seconds)::int AS included, sum(charged_seconds)::int AS charged, sum(charge_cents)::text AS charge FROM billing.usage_charges WHERE business_id = ${businessId}`,
      ).toEqual([{ included: 15_000, charged: 60, charge: "2" }]);
      expect((await collection.get(businessId, invoiceId)).invoice.status).toBe("open");
      const before =
        await sql`SELECT id, included_seconds, charged_seconds, charge_cents FROM billing.usage_charges WHERE business_id = ${businessId} ORDER BY id`;
      if (state === "current") {
        vi.setSystemTime(new Date(plan.periodEnd));
        await cycleService(db, collection).recover();
        const [account] =
          await sql`SELECT next_billing_at FROM billing.accounts WHERE business_id = ${businessId}`;
        expect(new Date(account!.next_billing_at).getTime()).toBeGreaterThan(Date.now());
        expect(
          await sql`SELECT count(*)::int AS n FROM billing.usage_charges WHERE business_id = ${businessId} AND invoice_id IS NOT NULL`,
        ).toEqual([{ n: 2 }]);
      }
      stripe.declinedMethods.clear();
      expect((await collection.collect(businessId, invoiceId)).invoice.status).toBe("paid");
      await usage.recover();
      expect(
        await sql`SELECT id, included_seconds, charged_seconds, charge_cents FROM billing.usage_charges WHERE business_id = ${businessId} ORDER BY id`,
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
      await sql`SELECT charge_cents, cost_cents FROM billing.usage_charges WHERE id = ${id}`,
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
    await sql`SELECT charge_cents, included_seconds FROM billing.usage_charges WHERE id = ${id}`,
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
      ).toEqual([{ total_cents: seconds ? 100 : 0, status: "paid", within_day: true }]);
      expect(
        await sql`SELECT renew, retired_at IS NOT NULL AS retired FROM billing.subscription_items`,
      ).toEqual(Array.from({ length: 5 }, () => ({ renew: false, retired: true })));
      expect(
        await sql`SELECT invoice_id IS NOT NULL AS billed FROM billing.usage_charges WHERE id = ${legId}`,
      ).toEqual([{ billed: true }]);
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
      await sql`SELECT count(*)::int AS n FROM billing.usage_charges WHERE id = ${id}`,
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

test("purchase recovery leaves pending number payments to provisioning", async () => {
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
    await cycleService(db, invoiceService(db)).recover();
    expect((await invoiceService(db).get(businessId, requestId)).invoice.status).toBe("open");
    expect(
      (await subscriptionService(db, invoiceService(db)).resume(businessId, requestId)).billing
        .invoice.status,
    ).toBe("paid");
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
        await sql`SELECT charge_cents, included_seconds FROM billing.usage_charges WHERE id = ${id}`,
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
        await sql`SELECT included_seconds, charged_seconds FROM billing.usage_charges WHERE id = ${id}`,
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
  const live = await currentPrices(db);
  await savePrices(
    db,
    live.version,
    { ...live.regularPrices, plan: { ...live.regularPrices.plan, price: "0.20" } },
    "test",
  );
  await sql`UPDATE billing.subscription_items SET included_us_minutes = 0 WHERE business_id = ${businessId} AND product = 'plan'`;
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
    knownUsageCents: "1",
    deferredCents: "20",
    expectedChargeCents: "0",
  });
  expect(scheduled[1]).toMatchObject({
    recurringCents: "20",
    knownUsageCents: "0",
    expectedChargeCents: "61",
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
      amountCents: "61",
      status: "paid",
    });
  } finally {
    vi.useRealTimers();
    await sql`TRUNCATE billing.accounts CASCADE`;
    await sql`DELETE FROM billing.price_lists WHERE version > 1`;
  }
});

test("forecast keeps unpaid invoices separate and stops projecting unpaid plan renewals", async () => {
  await unpaidRenewal();
  const forecast = await revenueForecast(drizzle(sql), 28);
  expect(forecast.outstandingCents).toBe("899");
  expect(forecast.days.every((day) => day.expectedChargeCents === "0")).toBe(true);
});

test("editing a sale schedule does not change the price of an earlier call", async () => {
  const db = drizzle(sql);
  const live = await currentPrices(db);
  const at = Temporal.Now.zonedDateTimeISO("America/New_York")
    .add({ days: 1 })
    .withPlainTime("10:01");
  const days = [at.dayOfWeek];
  await savePrices(db, live.version, live.regularPrices, "test", true, [
    { days, start: "10:00", end: "11:00" },
  ]);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(at.epochMilliseconds));
  try {
    await sql`UPDATE billing.subscription_items SET included_us_minutes = 0 WHERE business_id = ${businessId} AND product = 'plan'`;
    const earlier = await insertUsageLeg(false, 30);
    await savePrices(db, live.version + 1, live.regularPrices, "test", true, [
      { days, start: "12:00", end: "13:00" },
    ]);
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
    ).toBe("1");
  } finally {
    vi.useRealTimers();
    await sql`TRUNCATE billing.accounts CASCADE`;
    await sql`DELETE FROM billing.price_lists WHERE version > 1`;
  }
});
