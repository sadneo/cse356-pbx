import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";

const migrations = fileURLToPath(new URL("../drizzle/", import.meta.url));
let pg: StartedPostgreSqlContainer;
let admin: ReturnType<typeof postgres>;
let sql: ReturnType<typeof postgres>;

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18-alpine").withDatabase("pbx").start();
  admin = postgres(pg.getConnectionUri(), { max: 1, onnotice: () => {} });
  await admin`CREATE ROLE pbx_billing LOGIN NOINHERIT PASSWORD 'integration-only-password'`;
});

beforeEach(async () => {
  const name = `billing_${randomUUID().replaceAll("-", "")}`;
  await admin`CREATE DATABASE ${admin(name)}`;
  await admin`GRANT CREATE ON DATABASE ${admin(name)} TO pbx_billing`;
  const url = new URL(pg.getConnectionUri());
  url.pathname = `/${name}`;
  url.username = "pbx_billing";
  url.password = "integration-only-password";
  sql = postgres(url.toString(), { max: 1, onnotice: () => {} });
});

afterEach(async () => {
  await sql?.end();
});

afterAll(async () => {
  await admin?.end();
  await pg?.stop();
});

const migrateFrom = () =>
  migrate(drizzle(sql), { migrationsFolder: migrations, migrationsSchema: "billing" });

async function account() {
  const id = randomUUID();
  await sql`INSERT INTO billing.accounts (business_id, status, timezone)
    VALUES (${id}, 'pending', 'America/New_York')`;
  return id;
}

async function invoice(
  businessId: string,
  {
    kind = "signup",
    periodStart = "2026-11-11T05:00:00Z",
    periodEnd = "2026-11-18T05:00:00Z",
    totalCents = "909",
    paymentIntentId = null,
  }: {
    kind?: "signup" | "renewal";
    periodStart?: string;
    periodEnd?: string;
    totalCents?: string;
    paymentIntentId?: string | null;
  } = {},
) {
  const id = randomUUID();
  await sql`INSERT INTO billing.invoices
    (id, business_id, kind, period_start, period_end, created_at, total_cents, status,
     gateway_customer_id, setup_intent_id, payment_method_id, payment_intent_id)
    VALUES (${id}, ${businessId}, ${kind}, ${periodStart}, ${periodEnd},
      '2026-11-11T20:00:00Z', ${totalCents}, 'open', ${`cus_${businessId}`},
      ${`seti_${businessId}`}, ${`pm_${businessId}`}, ${paymentIntentId})`;
  return id;
}

test("fresh migrations require explicit account status and permit pending provisioning", async () => {
  await migrateFrom();
  await migrateFrom();
  await expect(sql`INSERT INTO billing.accounts (business_id, timezone)
    VALUES (${randomUUID()}, 'America/New_York')`).rejects.toMatchObject({ code: "23502" });
  const id = await account();
  expect(
    await sql`SELECT status, gateway_customer_id, setup_intent_id, setup_intent_at,
    payment_method_id, paid_through, next_check_at FROM billing.accounts WHERE business_id = ${id}`,
  ).toEqual([
    {
      status: "pending",
      gateway_customer_id: null,
      setup_intent_id: null,
      setup_intent_at: null,
      payment_method_id: null,
      paid_through: null,
      next_check_at: null,
    },
  ]);
});

test("nullable gateway references remain unique across businesses", async () => {
  await migrateFrom();
  const first = await account();
  const second = await account();
  await sql`UPDATE billing.accounts SET gateway_customer_id = 'cus_shared', setup_intent_id = 'seti_shared'
    WHERE business_id = ${first}`;
  await expect(sql`UPDATE billing.accounts SET gateway_customer_id = 'cus_shared'
    WHERE business_id = ${second}`).rejects.toMatchObject({ code: "23505" });
  await expect(sql`UPDATE billing.accounts SET setup_intent_id = 'seti_shared'
    WHERE business_id = ${second}`).rejects.toMatchObject({ code: "23505" });
});

test("signup uniqueness survives payment but allows replacement of a void invoice", async () => {
  await migrateFrom();
  const businessId = await account();
  const first = await invoice(businessId);
  await expect(invoice(businessId)).rejects.toMatchObject({ code: "23505" });
  await sql`UPDATE billing.invoices SET status = 'void' WHERE id = ${first}`;
  const replacement = await invoice(businessId);
  await sql`UPDATE billing.invoices SET status = 'paid', paid_at = '2026-11-11T20:01:00Z'
    WHERE id = ${replacement}`;
  await expect(invoice(businessId)).rejects.toMatchObject({ code: "23505" });
  await expect(invoice(await account())).resolves.toEqual(expect.any(String));
});

test("renewal uniqueness is per business and period and excludes void invoices", async () => {
  await migrateFrom();
  const businessId = await account();
  const first = await invoice(businessId, { kind: "renewal" });
  await expect(invoice(businessId, { kind: "renewal" })).rejects.toMatchObject({ code: "23505" });
  await invoice(businessId, {
    kind: "renewal",
    periodStart: "2026-11-18T05:00:00Z",
    periodEnd: "2026-11-25T05:00:00Z",
  });
  await invoice(businessId);
  await invoice(await account(), { kind: "renewal" });
  await sql`UPDATE billing.invoices SET status = 'void' WHERE id = ${first}`;
  const replacement = await invoice(businessId, { kind: "renewal" });
  await sql`UPDATE billing.invoices SET status = 'paid', paid_at = '2026-11-11T20:01:00Z'
    WHERE id = ${replacement}`;
  await expect(invoice(businessId, { kind: "renewal" })).rejects.toMatchObject({ code: "23505" });
});

test("invoices require a local account, a frozen pricing instant and a unique PaymentIntent", async () => {
  await migrateFrom();
  await expect(invoice(randomUUID())).rejects.toMatchObject({ code: "23503" });
  const businessId = await account();
  await expect(sql`INSERT INTO billing.invoices
    (business_id, kind, period_start, period_end, total_cents, status, gateway_customer_id,
     setup_intent_id, payment_method_id)
    VALUES (${businessId}, 'signup', '2026-11-11T05:00:00Z', '2026-11-18T05:00:00Z', 909,
      'open', 'cus_frozen', 'seti_frozen', 'pm_frozen')`).rejects.toMatchObject({
    code: "23502",
    column_name: "created_at",
  });
  await invoice(businessId, { paymentIntentId: "pi_shared" });
  await expect(invoice(await account(), { paymentIntentId: "pi_shared" })).rejects.toMatchObject({
    code: "23505",
  });
});

test("invoice lines preserve fractional cents and enforce their local composite identity", async () => {
  await migrateFrom();
  const id = await invoice(await account(), { totalCents: "6" });
  await expect(sql`INSERT INTO billing.invoice_lines
    (invoice_id, position, description, quantity, unit_price, amount_cents)
    VALUES (${randomUUID()}, 0, 'Usage', '1', '0.033', '3.3')`).rejects.toMatchObject({
    code: "23503",
  });
  await sql`INSERT INTO billing.invoice_lines
    (invoice_id, position, description, quantity, unit_price, amount_cents)
    VALUES (${id}, 0, 'Usage A', '1', '0.033', '3.3'), (${id}, 1, 'Usage B', '1', '0.033', '3.3')`;
  expect(
    await sql`SELECT quantity, unit_price, amount_cents FROM billing.invoice_lines
    WHERE invoice_id = ${id} ORDER BY position`,
  ).toEqual([
    { quantity: "1", unit_price: "0.033", amount_cents: "3.3" },
    { quantity: "1", unit_price: "0.033", amount_cents: "3.3" },
  ]);
  expect(
    await sql`SELECT floor(sum(amount_cents))::integer AS total FROM billing.invoice_lines
    WHERE invoice_id = ${id}`,
  ).toEqual([{ total: 6 }]);
  await expect(sql`INSERT INTO billing.invoice_lines
    (invoice_id, position, description, quantity, unit_price, amount_cents)
    VALUES (${id}, 0, 'Duplicate', '1', '0.033', '3.3')`).rejects.toMatchObject({ code: "23505" });
});

test("invalid periods and negative or non-finite invoice amounts are rejected", async () => {
  await migrateFrom();
  const businessId = await account();
  await expect(invoice(businessId, { periodEnd: "2026-11-11T05:00:00Z" })).rejects.toMatchObject({
    code: "23514",
  });
  await expect(invoice(businessId, { totalCents: "-1" })).rejects.toMatchObject({ code: "23514" });
  const id = await invoice(businessId);
  for (const [position, quantity, price, amount] of [
    [-1, "1", "1", "100"],
    [0, "-1", "1", "100"],
    [0, "1", "-1", "100"],
    [0, "1", "1", "-1"],
    [0, "NaN", "1", "100"],
    [0, "1", "Infinity", "100"],
    [0, "1", "1", "Infinity"],
  ] as const) {
    await expect(sql`INSERT INTO billing.invoice_lines
      (invoice_id, position, description, quantity, unit_price, amount_cents)
      VALUES (${id}, ${position}, 'Invalid', ${quantity}, ${price}, ${amount})`).rejects.toMatchObject(
      { code: "23514" },
    );
  }
});

const leg = (id: string, businessId: string, status: string) =>
  sql`INSERT INTO billing.usage_legs (id, business_id, session_id, source, source_leg_id, direction,
    callee, external, vendor, ended_at, answered_seconds, outcome, rating_status)
    VALUES (${id}, ${businessId}, ${randomUUID()}, 'kamailio', ${id}, 'outgoing', '+12015550100',
      true, 'us', '2026-11-12T00:00:00Z', 60, 'answered', ${status})`;

test("merging usage charges moves each charge onto its leg", async () => {
  // Migrate to the release before the merge by hiding the later journal entries.
  const before = await mkdtemp(join(tmpdir(), "billing-migrations-"));
  try {
    await cp(migrations, before, { recursive: true });
    const journalFile = join(before, "meta", "_journal.json");
    const journal = JSON.parse(await readFile(journalFile, "utf8")) as {
      entries: { idx: number }[];
    };
    journal.entries = journal.entries.filter((entry) => entry.idx < 4);
    await writeFile(journalFile, JSON.stringify(journal));
    await migrate(drizzle(sql), { migrationsFolder: before, migrationsSchema: "billing" });
  } finally {
    await rm(before, { recursive: true, force: true });
  }
  const businessId = await account();
  const invoiceId = await invoice(businessId);
  const [billed, unbilled, pending] = [randomUUID(), randomUUID(), randomUUID()];
  await leg(billed, businessId, "rated");
  await leg(unbilled, businessId, "rated");
  await leg(pending, businessId, "pending");
  for (const [id, invoice] of [
    [billed, invoiceId],
    [unbilled, null],
  ] as const)
    await sql`INSERT INTO billing.usage_charges (id, business_id, period_start, period_end, kind,
      billable_seconds, included_seconds, charged_seconds, customer_rate_per_minute,
      vendor_rate_per_minute, cost_cents, charge_cents, invoice_id)
      VALUES (${id}, ${businessId}, '2026-11-11T05:00:00Z', '2026-11-18T05:00:00Z', 'us', 60, 30,
        30, '0.02', '0.006', '0.6', '1.0', ${invoice})`;

  await migrateFrom();
  expect(
    await sql`SELECT id, kind, included_seconds, charge_cents, invoice_id, rated_at IS NOT NULL AS rated
      FROM billing.usage_legs ORDER BY id`,
  ).toEqual(
    [
      {
        id: billed,
        kind: "us",
        included_seconds: 30,
        charge_cents: "1.0",
        invoice_id: invoiceId,
        rated: true,
      },
      {
        id: unbilled,
        kind: "us",
        included_seconds: 30,
        charge_cents: "1.0",
        invoice_id: null,
        rated: true,
      },
      {
        id: pending,
        kind: null,
        included_seconds: null,
        charge_cents: null,
        invoice_id: null,
        rated: false,
      },
    ].sort((a, b) => a.id.localeCompare(b.id)),
  );
  expect(await sql`SELECT to_regclass('billing.usage_charges') AS charges`).toEqual([
    { charges: null },
  ]);
  // A rated leg needs its whole charge, and an unrated leg has none.
  await expect(leg(randomUUID(), businessId, "rated")).rejects.toMatchObject({ code: "23514" });
  await expect(
    sql`UPDATE billing.usage_legs SET charge_cents = '1' WHERE id = ${pending}`,
  ).rejects.toMatchObject({ code: "23514" });
});
