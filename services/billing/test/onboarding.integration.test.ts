import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { Billing } from "../src/onboarding.ts";
import { billingPolicyService } from "../src/policy.ts";
import { cycleService } from "../src/cycles.ts";
import { invoiceService } from "../src/invoices.ts";
import { initialPrices } from "../src/catalog.ts";
import { currentPrices, pricesAt, savePrices } from "../src/prices.ts";
import { withSale } from "./sale.ts";
import type { Customer, Gateway, Method, Payment, PaymentInput, Setup } from "../src/gateway.ts";

// Only the external gateway is replaced: transactions, locks, CAS and invoice math use real Postgres.
class GatewayFixture implements Gateway {
  customers = new Map<string, Customer>();
  setups = new Map<string, Setup>();
  methods = new Map<string, Method>();
  payments = new Map<string, Payment>();
  creates = 0;
  confirms = 0;
  charges = 0;
  cancels = 0;
  outcome = "succeeded";
  failure:
    | "customer_absent"
    | "create_lost"
    | "create_absent"
    | "confirm_lost"
    | "cancel_lost"
    | "get"
    | null = null;
  customerCreates = 0;
  barrier: (() => Promise<void>) | null = null;
  methodBarrier: (() => Promise<void>) | null = null;
  cancelBarrier: (() => Promise<void>) | null = null;
  // Keyed like the gateway's idempotency keys: a repeated create returns the same object.
  async createCustomer(businessId: string) {
    this.customerCreates++;
    if (this.failure === "customer_absent") throw new Error("Network outcome unknown");
    const customer = { id: `cus_${businessId}`, metadata: { business_id: businessId } };
    this.customers.set(customer.id, customer);
    return customer;
  }
  async findCustomer(businessId: string) {
    return [...this.customers.values()].find((c) => c.metadata.business_id === businessId) ?? null;
  }
  async createSetup(customerId: string) {
    const setup: Setup = {
      id: `seti_${randomUUID()}`,
      customer: customerId,
      status: "requires_payment_method",
      usage: "off_session",
      payment_method: null,
      client_secret: "setup_secret",
    };
    this.setups.set(setup.id, setup);
    return setup;
  }
  async getSetup(id: string) {
    return structuredClone(this.required(this.setups, id));
  }
  async getMethod(id: string) {
    if (this.methodBarrier) await this.methodBarrier();
    return structuredClone(this.required(this.methods, id));
  }
  async createPayment(input: PaymentInput) {
    this.creates++;
    if (this.failure === "create_absent") throw new Error("Network outcome unknown");
    const payment: Payment = {
      id: `pi_${input.id}`,
      customer: input.gateway_customer_id,
      amount: input.total_cents,
      currency: "usd",
      payment_method: input.payment_method_id,
      metadata: { invoice_id: input.id },
      status: "requires_confirmation",
      client_secret: "payment_secret",
    };
    this.payments.set(payment.id, payment);
    if (this.failure === "create_lost") throw new Error("Response lost");
    return structuredClone(payment);
  }
  async findPayment(customerId: string, invoiceId: string) {
    return structuredClone(
      [...this.payments.values()].find(
        (p) => p.customer === customerId && p.metadata.invoice_id === invoiceId,
      ) ?? null,
    );
  }
  async getPayment(id: string) {
    if (this.failure === "get") throw new Error("Gateway unavailable");
    return structuredClone(this.required(this.payments, id));
  }
  async confirmPayment(id: string) {
    if (this.barrier) await this.barrier();
    const payment = this.required(this.payments, id);
    if (payment.status !== "requires_confirmation") return;
    this.confirms++;
    payment.status = this.outcome;
    if (this.outcome === "succeeded") this.charges++;
    if (this.outcome === "requires_payment_method")
      payment.last_payment_error = { code: "card_declined" };
    if (this.failure === "confirm_lost") throw new Error("Confirm response lost");
  }
  async cancelPayment(id: string) {
    if (this.cancelBarrier) await this.cancelBarrier();
    const payment = this.required(this.payments, id);
    this.cancels++;
    if (payment.status !== "succeeded" && payment.status !== "processing")
      payment.status = "canceled";
    if (this.failure === "cancel_lost") throw new Error("Cancel response lost");
  }
  verify(id: string) {
    const setup = this.required(this.setups, id);
    setup.status = "succeeded";
    setup.payment_method = `pm_${id}`;
    this.methods.set(setup.payment_method, { id: setup.payment_method, customer: setup.customer });
  }
  required<T>(map: Map<string, T>, id: string): T {
    const value = map.get(id);
    if (!value) throw new Error("Fixture gateway object not found");
    return value;
  }
}

let pg: StartedPostgreSqlContainer;
let sql: ReturnType<typeof postgres>;
let billing: Billing;
let gateway: GatewayFixture;
let now: Date;
let businessId: string;
beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18-alpine").start();
  sql = postgres(pg.getConnectionUri(), { max: 5, onnotice: () => {} });
  await migrate(drizzle(sql), {
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    migrationsSchema: "billing",
  });
});
beforeEach(async () => {
  await sql`TRUNCATE billing.accounts CASCADE`;
  now = new Date("2026-11-11T20:00:00Z");
  businessId = randomUUID();
  gateway = new GatewayFixture();
  billing = new Billing(
    drizzle(sql),
    gateway,
    "pk_test",
    async () => ({ timezone: "America/New_York" }),
    () => now,
  );
});
afterAll(async () => {
  await sql?.end();
  await pg?.stop();
});

async function verified() {
  const setup = await billing.setup(businessId);
  gateway.verify(setup.setupIntentId);
  return setup.setupIntentId;
}
async function openPayment(status = "processing") {
  gateway.outcome = status;
  const setup = await verified();
  await billing.complete(businessId, setup);
  const [invoice] = await sql`SELECT * FROM billing.invoices`;
  if (!invoice) throw new Error("Expected frozen invoice");
  const payment = gateway.required(gateway.payments, invoice.payment_intent_id);
  return { setup, invoice, payment };
}

test("policy preserves main account status when coverage history is unavailable", async () => {
  const policy = billingPolicyService(drizzle(sql));
  for (const status of ["pending", "active", "past_due"] as const) {
    const id = randomUUID();
    await sql`INSERT INTO billing.accounts (business_id, status, timezone) VALUES (${id}, ${status}, 'America/New_York')`;
    await policy.refresh(id);
    expect(
      await sql`SELECT status, policy_published FROM billing.accounts WHERE business_id = ${id}`,
    ).toEqual([{ status, policy_published: true }]);
  }
});

test("a cancelled base plan stops coverage at its period end despite empty renewals", async () => {
  const db = drizzle(sql);
  expect(await billing.complete(businessId, await verified())).toEqual({ status: "active" });
  await sql`UPDATE billing.subscription_items SET renew = false WHERE business_id = ${businessId}`;
  const [signup] =
    await sql`SELECT paid_through FROM billing.accounts WHERE business_id = ${businessId}`;
  if (!signup) throw new Error("Expected billing account");
  const days = Math.ceil((new Date(signup.paid_through).getTime() - Date.now()) / 86_400_000) + 2;
  const shift = `${days} days`;
  await sql`UPDATE billing.accounts SET signed_up_at = signed_up_at - ${shift}::interval, next_billing_at = next_billing_at - ${shift}::interval, paid_through = paid_through - ${shift}::interval WHERE business_id = ${businessId}`;
  await sql`UPDATE billing.subscription_items SET effective_at = effective_at - ${shift}::interval, period_start = period_start - ${shift}::interval, period_end = period_end - ${shift}::interval WHERE business_id = ${businessId}`;
  await sql`UPDATE billing.subscription_periods SET period_start = period_start - ${shift}::interval, period_end = period_end - ${shift}::interval WHERE subscription_id IN (SELECT id FROM billing.subscription_items WHERE business_id = ${businessId})`;
  await sql`UPDATE billing.invoices SET created_at = created_at - ${shift}::interval, period_start = period_start - ${shift}::interval, period_end = period_end - ${shift}::interval WHERE business_id = ${businessId}`;
  const [ended] =
    await sql`SELECT paid_through FROM billing.accounts WHERE business_id = ${businessId}`;

  await cycleService(db, invoiceService(db), async () => false).recover();
  expect(
    await sql`SELECT i.status, i.total_cents::text AS total FROM billing.billing_cycles c JOIN billing.invoices i ON i.id = c.invoice_id WHERE c.business_id = ${businessId}`,
  ).toEqual([{ status: "paid", total: "0" }]);
  await billingPolicyService(db).refresh(businessId);

  expect(
    await sql`SELECT status, paid_through FROM billing.accounts WHERE business_id = ${businessId}`,
  ).toEqual([{ status: "past_due", paid_through: ended?.paid_through }]);
});
test("setup reload reuses its customer and setup while explicit replacement preserves the saved card", async () => {
  const first = await billing.setup(businessId);
  expect(await billing.setup(businessId)).toEqual(first);
  const replacement = await billing.setup(businessId, true);
  expect(replacement.setupIntentId).not.toBe(first.setupIntentId);
  expect(gateway.customers.size).toBe(1);
  expect(await sql`SELECT status, payment_method_id FROM billing.accounts`).toEqual([
    { status: "pending", payment_method_id: null },
  ]);
});
test("simultaneous completions freeze and charge one prorated invoice", async () => {
  const setup = await verified();
  await Promise.allSettled(Array.from({ length: 4 }, () => billing.complete(businessId, setup)));
  expect(await billing.complete(businessId, setup)).toEqual({ status: "active" });
  expect(
    await sql`SELECT total_cents, status, period_start, period_end FROM billing.invoices`,
  ).toEqual([
    {
      total_cents: 818,
      status: "paid",
      period_start: "2026-11-11 05:00:00+00",
      period_end: "2026-11-18 05:00:00+00",
    },
  ]);
  expect(await sql`SELECT amount_cents, unit_price FROM billing.invoice_lines`).toEqual([
    { amount_cents: "818", unit_price: "8.99" },
  ]);
  expect(gateway.creates).toBe(1);
  expect(gateway.charges).toBe(1);
  expect(await sql`SELECT paid_through FROM billing.accounts`).toEqual([
    { paid_through: "2026-11-18 05:00:00+00" },
  ]);
  expect(
    await sql`SELECT product, quantity, included_extensions, included_us_minutes FROM billing.subscription_items`,
  ).toEqual([{ product: "plan", quantity: 1, included_extensions: 5, included_us_minutes: 250 }]);
  expect(await sql`SELECT count(*)::int AS total FROM billing.subscription_periods`).toEqual([
    { total: 1 },
  ]);
  expect(
    await sql`SELECT next_billing_at = paid_through AS scheduled, signed_up_at IS NOT NULL AS anchored FROM billing.accounts`,
  ).toEqual([{ scheduled: true, anchored: true }]);
});
test("lost unconfirmed create recovers by metadata without replaying creation", async () => {
  const setup = await verified();
  gateway.failure = "create_lost";
  await expect(billing.complete(businessId, setup)).rejects.toMatchObject({
    code: "SERVICE_UNAVAILABLE",
  });
  gateway.failure = null;
  expect(await billing.complete(businessId, setup)).toEqual({ status: "active" });
  expect(gateway.creates).toBe(1);
  expect(gateway.charges).toBe(1);
});
test("an unknown payment create that never arrived is re-sent instead of locking signup", async () => {
  const setup = await verified();
  gateway.failure = "create_absent";
  await expect(billing.complete(businessId, setup)).rejects.toMatchObject({
    code: "SERVICE_UNAVAILABLE",
  });
  expect(
    await sql`SELECT payment_create_started_at IS NOT NULL AS claimed FROM billing.invoices`,
  ).toEqual([{ claimed: true }]);
  gateway.failure = null;
  expect(await billing.complete(businessId, setup)).toEqual({ status: "active" });
  expect(gateway.creates).toBe(2);
  expect(gateway.payments.size).toBe(1);
  expect(gateway.charges).toBe(1);
});
test("an expired invoice whose payment create never arrived is replaced, not left open", async () => {
  const setup = await verified();
  gateway.failure = "create_absent";
  await expect(billing.complete(businessId, setup)).rejects.toMatchObject({
    code: "SERVICE_UNAVAILABLE",
  });
  gateway.failure = null;
  now = new Date("2026-11-12T20:00:00Z");
  expect(await billing.complete(businessId, setup)).toEqual({ status: "active" });
  expect(gateway.charges).toBe(1);
  expect(await sql`SELECT status FROM billing.invoices ORDER BY created_at`).toEqual([
    { status: "void" },
    { status: "paid" },
  ]);
});
test("an unknown customer create that never arrived is re-sent instead of locking signup", async () => {
  gateway.failure = "customer_absent";
  await expect(billing.setup(businessId)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
  expect(
    await sql`SELECT customer_create_started_at IS NOT NULL AS claimed, gateway_customer_id FROM billing.accounts`,
  ).toEqual([{ claimed: true, gateway_customer_id: null }]);
  gateway.failure = null;
  const setup = await billing.setup(businessId);
  expect(setup.clientSecret).toBe("setup_secret");
  expect(gateway.customerCreates).toBe(2);
  expect(gateway.customers.size).toBe(1);
  expect(await sql`SELECT gateway_customer_id FROM billing.accounts`).toEqual([
    { gateway_customer_id: `cus_${businessId}` },
  ]);
});
test("lost confirmation success settles once from GET", async () => {
  const setup = await verified();
  gateway.failure = "confirm_lost";
  expect(await billing.complete(businessId, setup)).toEqual({ status: "active" });
  expect(await billing.complete(businessId, setup)).toEqual({ status: "active" });
  expect(gateway.charges).toBe(1);
});
test.each(["processing", "requires_capture", "unrecognized", "requires_payment_method"])(
  "%s cannot activate or trigger another charge",
  async (status) => {
    const { setup, payment } = await openPayment("processing");
    payment.status = status;
    await billing.complete(businessId, setup).catch(() => undefined);
    expect(await billing.account(businessId)).toMatchObject({ status: "pending" });
    expect(gateway.creates).toBe(1);
    expect(gateway.charges).toBe(0);
    expect(await sql`SELECT status FROM billing.invoices`).toEqual([{ status: "open" }]);
  },
);
test.each(["requires_action", "authentication_required"])(
  "%s returns only the frozen payment authentication",
  async (status) => {
    const { setup, payment } = await openPayment();
    payment.status = status === "requires_action" ? status : "requires_payment_method";
    payment.last_payment_error = { code: status };
    expect(await billing.complete(businessId, setup)).toEqual({
      status: "pending",
      nextAction: {
        type: "authenticate",
        clientSecret: "payment_secret",
        paymentMethodId: payment.payment_method,
      },
    });
    expect(gateway.confirms).toBe(1);
  },
);
test.each(["customer", "amount", "currency", "payment_method", "metadata"])(
  "mismatched payment %s fails closed",
  async (field) => {
    const { setup, payment } = await openPayment();
    Object.assign(payment, {
      [field]: field === "amount" ? 999 : field === "metadata" ? {} : "wrong",
    });
    payment.status = "succeeded";
    await expect(billing.complete(businessId, setup)).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });
    expect(await sql`SELECT status FROM billing.invoices`).toEqual([{ status: "open" }]);
  },
);
test("stale and foreign setup paths disclose no payment secret or state mutation", async () => {
  const { setup, payment } = await openPayment("requires_action");
  await billing.setup(businessId, true);
  expect(await billing.complete(businessId, setup)).toEqual({ status: "pending" });
  expect(await billing.complete(randomUUID(), setup)).toEqual({ status: "pending" });
  expect(payment.status).toBe("requires_action");
  expect(gateway.cancels).toBe(0);
});
test("verified foreign payment method never freezes an invoice", async () => {
  const setup = await verified();
  const method = gateway.required(gateway.methods, `pm_${setup}`);
  method.customer = "cus_foreign";
  await expect(billing.complete(businessId, setup)).rejects.toMatchObject({
    code: "SERVICE_UNAVAILABLE",
  });
  expect(await sql`SELECT * FROM billing.invoices`).toHaveLength(0);
});
test("decline is canceled and verified before requesting another card", async () => {
  gateway.outcome = "requires_payment_method";
  const setup = await verified();
  expect(await billing.complete(businessId, setup)).toEqual({
    status: "pending",
    nextAction: { type: "new_card" },
  });
  expect([...gateway.payments.values()][0]?.status).toBe("canceled");
  expect(await sql`SELECT status FROM billing.invoices`).toEqual([{ status: "void" }]);
  const replacement = await verified();
  gateway.outcome = "succeeded";
  expect(await billing.complete(businessId, replacement)).toEqual({ status: "active" });
  expect(gateway.charges).toBe(1);
});
test("processing remains open even beyond expiry", async () => {
  const { setup } = await openPayment();
  now = new Date("2026-11-12T20:00:00Z");
  expect(await billing.complete(businessId, setup)).toEqual({ status: "pending" });
  expect(await sql`SELECT status FROM billing.invoices`).toEqual([{ status: "open" }]);
  expect(gateway.creates).toBe(1);
});
test("expired successful payment settles its frozen period and reports historical past due", async () => {
  const { setup, payment } = await openPayment();
  payment.status = "succeeded";
  now = new Date("2026-11-28T05:00:00Z");
  expect(await billing.complete(businessId, setup)).toEqual({ status: "past_due" });
  expect(await sql`SELECT status, paid_through FROM billing.accounts`).toEqual([
    { status: "past_due", paid_through: "2026-11-18 05:00:00+00" },
  ]);
  expect(await sql`SELECT status FROM billing.invoices`).toEqual([{ status: "paid" }]);
});
test("GET enforces the exact grace boundary without waiting for worker state", async () => {
  const setup = await verified();
  await billing.complete(businessId, setup);
  now = new Date("2026-11-19T04:59:59.999Z");
  expect(await billing.account(businessId)).toMatchObject({ status: "active" });
  now = new Date("2026-11-19T05:00:00Z");
  expect(await billing.account(businessId)).toMatchObject({ status: "past_due" });
});
test("closed-tab verified setups older than two hours resume without Identity", async () => {
  await verified();
  now = new Date("2026-11-11T22:01:00Z");
  billing = new Billing(
    drizzle(sql),
    gateway,
    "pk_test",
    async () => {
      throw new Error("Identity down");
    },
    () => now,
  );
  await billing.resume();
  expect(await billing.account(businessId)).toMatchObject({ status: "active" });
  expect(gateway.charges).toBe(1);
});
test("worker expires entitlement without gateway I/O", async () => {
  const setup = await verified();
  await billing.complete(businessId, setup);
  gateway.failure = "get";
  now = new Date("2026-11-19T05:00:00Z");
  await billing.resume();
  expect(await sql`SELECT status, next_check_at FROM billing.accounts`).toEqual([
    { status: "past_due", next_check_at: null },
  ]);
});
test("active closed-tab replacement saves verified card without signup recharge or extending paid-through", async () => {
  const setup = await verified();
  await billing.complete(businessId, setup);
  const replacement = await billing.setup(businessId, true);
  gateway.verify(replacement.setupIntentId);
  now = new Date("2026-11-11T22:01:00Z");
  await billing.resume();
  expect(await sql`SELECT payment_method_id, paid_through FROM billing.accounts`).toEqual([
    {
      payment_method_id: `pm_${replacement.setupIntentId}`,
      paid_through: "2026-11-18 05:00:00+00",
    },
  ]);
  expect(gateway.charges).toBe(1);
});
test("terminal canceled setup stops polling and a new setup schedules work", async () => {
  const setup = await billing.setup(businessId);
  gateway.required(gateway.setups, setup.setupIntentId).status = "canceled";
  now = new Date("2026-11-11T20:01:00Z");
  await billing.resume();
  expect(await sql`SELECT next_check_at FROM billing.accounts`).toEqual([{ next_check_at: null }]);
  await billing.setup(businessId);
  expect(await sql`SELECT next_check_at IS NOT NULL AS scheduled FROM billing.accounts`).toEqual([
    { scheduled: true },
  ]);
});

test.each(["requires_capture", "unrecognized"])(
  "expired %s is not canceled or replaced",
  async (status) => {
    const { setup, payment } = await openPayment();
    payment.status = status;
    now = new Date("2026-11-12T20:00:00Z");
    await expect(billing.complete(businessId, setup)).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });
    expect(gateway.cancels).toBe(0);
    expect(gateway.creates).toBe(1);
  },
);
test("restart after a confirmed decline cancellation still requests a new card", async () => {
  const { setup, payment } = await openPayment();
  payment.status = "canceled";
  payment.last_payment_error = { code: "card_declined" };
  expect(await billing.complete(businessId, setup)).toEqual({
    status: "pending",
    nextAction: { type: "new_card" },
  });
  expect(gateway.creates).toBe(1);
});
test("stale non-success cancels before replacement and preserves old frozen values", async () => {
  const { setup, payment, invoice } = await openPayment("requires_action");
  now = new Date("2026-11-11T20:11:00Z");
  gateway.outcome = "succeeded";
  expect(await billing.complete(businessId, setup)).toEqual({ status: "active" });
  expect(payment.status).toBe("canceled");
  expect(
    await sql`SELECT status, total_cents, payment_method_id FROM billing.invoices WHERE id = ${invoice.id}`,
  ).toEqual([{ status: "void", total_cents: 818, payment_method_id: payment.payment_method }]);
  expect(gateway.charges).toBe(1);
});
test("failed GET leaves the invoice open and schedules transient backoff", async () => {
  const { setup } = await openPayment();
  gateway.failure = "get";
  await expect(billing.complete(businessId, setup)).rejects.toMatchObject({
    code: "SERVICE_UNAVAILABLE",
  });
  expect(await sql`SELECT status FROM billing.invoices`).toEqual([{ status: "open" }]);
  expect(
    await sql`SELECT next_check_at = '2026-11-11T20:01:00Z'::timestamptz AS delayed FROM billing.accounts`,
  ).toEqual([{ delayed: true }]);
});

function barrier() {
  let entered!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    reached,
    release,
    pause: async () => {
      entered();
      await wait;
    },
  };
}
test("an old verified card cannot overwrite a newer setup after the gateway call", async () => {
  const old = await verified();
  const gate = barrier();
  gateway.methodBarrier = gate.pause;
  const completing = billing.complete(businessId, old);
  await gate.reached;
  const next = await billing.setup(businessId, true);
  gate.release();
  await completing;
  expect(await sql`SELECT setup_intent_id, payment_method_id FROM billing.accounts`).toEqual([
    { setup_intent_id: next.setupIntentId, payment_method_id: null },
  ]);
  expect(gateway.charges).toBe(0);
});
test("clearing an old declined setup cannot clear the replacement requested during cancellation", async () => {
  const { setup, payment } = await openPayment();
  payment.status = "requires_payment_method";
  payment.last_payment_error = { code: "card_declined" };
  const gate = barrier();
  gateway.cancelBarrier = gate.pause;
  const completing = billing.complete(businessId, setup);
  await gate.reached;
  const next = await billing.setup(businessId, true);
  gate.release();
  await completing;
  expect(await sql`SELECT setup_intent_id FROM billing.accounts`).toEqual([
    { setup_intent_id: next.setupIntentId },
  ]);
});
test("canceled replacement setup cannot stop an open invoice from being resumed", async () => {
  await openPayment();
  const next = await billing.setup(businessId, true);
  gateway.required(gateway.setups, next.setupIntentId).status = "canceled";
  await billing.complete(businessId, next.setupIntentId);
  expect(await sql`SELECT next_check_at IS NOT NULL AS scheduled FROM billing.accounts`).toEqual([
    { scheduled: true },
  ]);
});
test("cancel error followed by GET success settles rather than replacing", async () => {
  const { setup, payment } = await openPayment("requires_action");
  now = new Date("2026-11-11T20:11:00Z");
  gateway.cancelBarrier = async () => {
    payment.status = "succeeded";
  };
  gateway.failure = "cancel_lost";
  expect(await billing.complete(businessId, setup)).toEqual({ status: "active" });
  expect(gateway.creates).toBe(1);
  expect(await sql`SELECT status FROM billing.invoices`).toEqual([{ status: "paid" }]);
});

test.each(["canceled", "requires_payment_method"])(
  "%s replacement cannot suppress paid-account grace expiry",
  async (status) => {
    const setup = await verified();
    await billing.complete(businessId, setup);
    const replacement = await billing.setup(businessId, true);
    gateway.required(gateway.setups, replacement.setupIntentId).status = status;
    now = new Date("2026-11-11T20:01:00Z");
    await billing.resume();
    expect(await sql`SELECT next_check_at IS NOT NULL AS scheduled FROM billing.accounts`).toEqual([
      { scheduled: true },
    ]);
    now = new Date("2026-11-19T05:00:00Z");
    await billing.resume();
    expect(await sql`SELECT status FROM billing.accounts`).toEqual([{ status: "past_due" }]);
  },
);
test("invoice captures one pricing instant after acquiring its account lock", async () => {
  const setup = await verified();
  const method = barrier();
  gateway.methodBarrier = method.pause;
  const completing = billing.complete(businessId, setup);
  await method.reached;
  const lock = barrier();
  const locking = sql.begin(async (tx) => {
    await tx`SELECT business_id FROM billing.accounts WHERE business_id = ${businessId} FOR UPDATE`;
    await lock.pause();
  });
  await lock.reached;
  method.release();
  try {
    await expect
      .poll(
        async () =>
          (
            await sql`SELECT count(*)::int AS blocked FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND query LIKE '%from "billing"."accounts"%for update'`
          )[0]?.blocked,
      )
      .toBe(1);
    now = new Date("2026-11-11T20:09:00Z");
  } finally {
    lock.release();
  }
  await locking;
  await completing;
  expect(await sql`SELECT created_at, total_cents FROM billing.invoices`).toEqual([
    { created_at: "2026-11-11 20:09:00+00", total_cents: 817 },
  ]);
});

test("a price change between signup invoice and payment keeps the charged price list", async () => {
  const { setup, invoice, payment } = await openPayment();
  expect(invoice.price_list_version).toBe(1);
  const changed = structuredClone(initialPrices);
  changed.plan = { price: "9.99", includedExtensions: 3, includedUsMinutes: 100 };
  await savePrices(drizzle(sql), 1, changed, "test");
  try {
    payment.status = "succeeded";
    expect(await billing.complete(businessId, setup)).toEqual({ status: "active" });
    expect(
      await sql`SELECT unit_price, included_extensions, included_us_minutes FROM billing.subscription_items`,
    ).toEqual([{ unit_price: "8.99", included_extensions: 5, included_us_minutes: 250 }]);
  } finally {
    await sql`DELETE FROM billing.price_lists WHERE version > 1`;
  }
});

test("operator price saves are versioned, checked, and reject stale or concurrent edits", async () => {
  const db = drizzle(sql);
  const cheaper = structuredClone(initialPrices);
  cheaper.extension = "1.49";
  try {
    const before = new Date();
    await expect(savePrices(db, 2, cheaper, "test")).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      savePrices(db, 1, { ...cheaper, extension: "11.51" }, "test"),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const results = await Promise.allSettled([
      savePrices(db, 1, cheaper, "test"),
      savePrices(db, 1, cheaper, "test"),
    ]);
    expect(results.map((result) => result.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    expect((await currentPrices(db)).prices.extension).toBe("1.49");
    expect((await pricesAt(db, before)).version).toBe(1);
    expect((await pricesAt(db, new Date())).version).toBe(2);
  } finally {
    await sql`DELETE FROM billing.price_lists WHERE version > 1`;
  }
});

test("flash sale signup verifies a card without a charge and keeps regular renewal prices", async () => {
  const db = drizzle(sql);
  const live = await currentPrices(db);
  await savePrices(db, live.version, withSale(live.regularPrices), "test");
  try {
    now = new Date("2026-11-18T08:30:00Z");
    const setup = await billing.setup(businessId);
    expect(await billing.complete(businessId, setup.setupIntentId)).toEqual({ status: "pending" });
    gateway.verify(setup.setupIntentId);
    expect(await billing.complete(businessId, setup.setupIntentId)).toEqual({ status: "active" });
    expect(gateway.creates).toBe(0);
    expect(
      await sql`SELECT total_cents, status FROM billing.invoices WHERE business_id = ${businessId}`,
    ).toEqual([{ total_cents: 0, status: "paid" }]);
    expect(
      await sql`SELECT unit_price, included_extensions, included_us_minutes FROM billing.subscription_items WHERE business_id = ${businessId}`,
    ).toEqual([{ unit_price: "8.99", included_extensions: 5, included_us_minutes: 250 }]);
    expect(await billing.complete(businessId, setup.setupIntentId)).toEqual({ status: "active" });
    expect(gateway.creates).toBe(0);
  } finally {
    await sql`TRUNCATE billing.accounts CASCADE`;
    await sql`DELETE FROM billing.price_lists WHERE version > 1`;
  }
});

test("policy publishes the recording entitlement while a paid add-on period is current", async () => {
  // The policy and the fixture rows below use the real clock, so the plan must be current too.
  now = new Date();
  const policy = billingPolicyService(drizzle(sql));
  expect(await billing.complete(businessId, await verified())).toEqual({ status: "active" });
  const published = async () =>
    (
      await sql`SELECT payload FROM billing.outbox WHERE type = 'billing.account.updated' AND aggregate_id = ${businessId} ORDER BY aggregate_version DESC LIMIT 1`
    )[0]?.payload.recording;
  await policy.refresh(businessId);
  expect(await published()).toBe(false);

  const item = randomUUID();
  await sql`INSERT INTO billing.invoices (id, business_id, kind, period_start, period_end, created_at, total_cents, status, gateway_customer_id, setup_intent_id, payment_method_id)
    SELECT ${item}, business_id, 'purchase', now() - interval '1 day', now() + interval '1 day', now(), 199, 'paid', gateway_customer_id, setup_intent_id, payment_method_id
    FROM billing.invoices WHERE business_id = ${businessId} LIMIT 1`;
  await sql`INSERT INTO billing.subscription_items (id, business_id, product, resource_ref, quantity, unit_price, initial_invoice_id, effective_at, period_start, period_end)
    VALUES (${item}, ${businessId}, 'call_recording', 'call_recording', 1, '1.99', ${item}, now(), now() - interval '1 day', now() + interval '1 day')`;
  await sql`INSERT INTO billing.subscription_periods (subscription_id, period_start, period_end, invoice_id)
    VALUES (${item}, now() - interval '1 day', now() + interval '1 day', ${item})`;
  await policy.recover();
  expect(await published()).toBe(true);

  await sql`UPDATE billing.subscription_periods SET period_end = now() WHERE subscription_id = ${item}`;
  await sql`UPDATE billing.subscription_items SET period_end = now(), renew = false WHERE id = ${item}`;
  await policy.recover();
  expect(await published()).toBe(false);
});
