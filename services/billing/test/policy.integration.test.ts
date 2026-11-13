import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { stripeFixture } from "../../../test/stripe.ts";
import { Billing } from "../src/onboarding.ts";
import { createGateway } from "../src/gateway.ts";
import { invoiceService } from "../src/invoices.ts";
import { subscriptionService } from "../src/subscriptions.ts";
import { compensationService } from "../src/compensations.ts";
import { cycleService } from "../src/cycles.ts";
import { billingPolicyService } from "../src/policy.ts";

const stripe = stripeFixture();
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
  expect(before.invoice).toMatchObject({ status: "open", amountCents: "999" });
  expect(await subscriptions.update(businessId, planId, false)).toMatchObject({ renew: false });
  expect(await subscriptions.update(businessId, planId, false)).toMatchObject({ renew: false });
  await expect(subscriptions.update(businessId, planId, true)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect((await collection.get(businessId, invoiceId)).invoice).toEqual(before.invoice);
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
