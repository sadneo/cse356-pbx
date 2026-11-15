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
import { callLegSchema } from "@pbx/contracts/api";

const migrations = fileURLToPath(new URL("../drizzle/", import.meta.url));
let legacyMigrations: string;
let pg: StartedPostgreSqlContainer;
let admin: ReturnType<typeof postgres>;
let sql: ReturnType<typeof postgres>;

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18-alpine").withDatabase("pbx").start();
  admin = postgres(pg.getConnectionUri(), { max: 1, onnotice: () => {} });
  await admin`CREATE ROLE pbx_billing LOGIN NOINHERIT PASSWORD 'integration-only-password'`;
  legacyMigrations = await mkdtemp(join(tmpdir(), "pbx-billing-migrations-"));
  await cp(migrations, legacyMigrations, { recursive: true });
  const journalPath = join(legacyMigrations, "meta/_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
    entries: { tag: string }[];
  };
  journal.entries = journal.entries.filter(({ tag }) =>
    ["0000_initial", "0001_usage_legs"].includes(tag),
  );
  await writeFile(journalPath, JSON.stringify(journal));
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
  if (legacyMigrations) await rm(legacyMigrations, { recursive: true, force: true });
});

const migrateFrom = (folder = migrations) =>
  migrate(drizzle(sql), { migrationsFolder: folder, migrationsSchema: "billing" });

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

test.each([6, 7])(
  "policy migration %i invalidates snapshots once without changing invoices",
  async (version) => {
    const folder = await mkdtemp(join(tmpdir(), "pbx-policy-migrations-"));
    try {
      await cp(migrations, folder, { recursive: true });
      const journalPath = join(folder, "meta/_journal.json");
      const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
        entries: { idx: number }[];
      };
      journal.entries = journal.entries.filter(({ idx }) => idx < version);
      await writeFile(journalPath, JSON.stringify(journal));
      await migrateFrom(folder);
      const businessId = await account();
      const id = await invoice(businessId);
      await sql`UPDATE billing.accounts SET status = 'past_due', policy_published = true, revision = 7 WHERE business_id = ${businessId}`;
      await sql`UPDATE billing.invoices SET status = 'paid', paid_at = now() WHERE id = ${id}`;
      const before = await sql`SELECT * FROM billing.invoices WHERE id = ${id}`;
      await migrateFrom();
      expect(
        await sql`SELECT status, policy_published, revision FROM billing.accounts WHERE business_id = ${businessId}`,
      ).toEqual([{ status: "past_due", policy_published: false, revision: 7 }]);
      // Migration 13 also ties existing signup invoices to the seeded price list.
      expect(await sql`SELECT * FROM billing.invoices WHERE id = ${id}`).toEqual([
        { ...before[0], price_list_version: 1 },
      ]);
      await sql`UPDATE billing.accounts SET policy_published = true WHERE business_id = ${businessId}`;
      await migrateFrom();
      expect(
        await sql`SELECT policy_published FROM billing.accounts WHERE business_id = ${businessId}`,
      ).toEqual([{ policy_published: true }]);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  },
);

test("upgrading the original billing history preserves populated active and past-due accounts", async () => {
  await migrateFrom(legacyMigrations);
  const active = randomUUID();
  const overdue = randomUUID();
  await sql`INSERT INTO billing.accounts (business_id, status, timezone, revision, created_at)
    VALUES (${active}, 'active', 'America/New_York', 7, '2026-11-11T20:00:00Z'),
      (${overdue}, 'past_due', 'Europe/Paris', 9, '2026-11-11T20:00:00Z')`;
  await migrateFrom();
  await migrateFrom();
  expect(
    await sql`SELECT business_id, status, timezone, revision,
    created_at = '2026-11-11T20:00:00Z'::timestamptz AS original_time FROM billing.accounts`,
  ).toEqual(
    expect.arrayContaining([
      {
        business_id: active,
        status: "active",
        timezone: "America/New_York",
        revision: 7,
        original_time: true,
      },
      {
        business_id: overdue,
        status: "past_due",
        timezone: "Europe/Paris",
        revision: 9,
        original_time: true,
      },
    ]),
  );
  await expect(account()).resolves.toEqual(expect.any(String));
});

test("upgrading main preserves paid invoices and initializes recurring coverage once", async () => {
  const folder = await mkdtemp(join(tmpdir(), "pbx-main-migrations-"));
  try {
    await cp(migrations, folder, { recursive: true });
    const journalPath = join(folder, "meta/_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
      entries: { idx: number }[];
    };
    journal.entries = journal.entries.filter(({ idx }) => idx <= 3);
    await writeFile(journalPath, JSON.stringify(journal));
    await migrateFrom(folder);
    const businessId = await account();
    const id = await invoice(businessId);
    await sql`UPDATE billing.invoices SET status = 'paid', paid_at = created_at WHERE id = ${id}`;
    await sql`INSERT INTO billing.invoice_lines (invoice_id, position, description, quantity, unit_price, amount_cents)
      VALUES (${id}, 0, 'Base plan', '1', '9.99', '909')`;
    await sql`UPDATE billing.accounts SET status = 'active', paid_through = '2026-11-18T05:00:00Z'
      WHERE business_id = ${businessId}`;
    await sql`INSERT INTO billing.usage_legs (business_id, session_id, source, source_leg_id,
      direction, caller, callee, external, started_at, answered_at, ended_at, answered_seconds, outcome)
      VALUES (${businessId}, ${randomUUID()}, 'freeswitch', 'historical-main-call', 'internal',
        '101', '102', false, '2026-11-11T21:00:00Z', '2026-11-11T21:00:00Z', '2026-11-11T21:00:01Z', 1, 'answered')`;
    await migrateFrom();
    await migrateFrom();
    expect(
      await sql`SELECT total_cents, exact_amount_cents, status FROM billing.invoices WHERE id = ${id}`,
    ).toEqual([{ total_cents: 909, exact_amount_cents: "909", status: "paid" }]);
    expect(
      await sql`SELECT signed_up_at IS NOT NULL AS anchored, next_billing_at = paid_through AS scheduled
      FROM billing.accounts WHERE business_id = ${businessId}`,
    ).toEqual([{ anchored: true, scheduled: true }]);
    expect(
      await sql`SELECT product, unit_price, initial_invoice_id FROM billing.subscription_items`,
    ).toEqual([{ product: "plan", unit_price: "9.99", initial_invoice_id: id }]);
    expect(await sql`SELECT invoice_id FROM billing.subscription_periods`).toEqual([
      { invoice_id: id },
    ]);
    const [leg] =
      await sql`SELECT payload FROM billing.usage_legs WHERE source_leg_id = 'historical-main-call'`;
    expect(callLegSchema.safeParse(leg?.payload).success).toBe(true);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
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

test("later migrations can use pending in the same upgrade transaction", async () => {
  await migrateFrom(legacyMigrations);
  const folder = join(legacyMigrations, "pending-probe");
  await cp(migrations, folder, { recursive: true });
  const journalPath = join(folder, "meta/_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as {
    entries: { idx: number; when: number; tag: string }[];
  };
  const last = journal.entries.at(-1);
  if (!last) throw new Error("Missing billing migration history");
  const tag = "9999_pending_probe";
  journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1, tag });
  await writeFile(journalPath, JSON.stringify(journal));
  // Consume pending before Drizzle commits the batch, reproducing the ADD VALUE failure.
  await writeFile(
    join(folder, `${tag}.sql`),
    "CREATE INDEX pending_probe_idx ON billing.accounts (business_id) WHERE status = 'pending';",
  );
  await migrateFrom(folder);
  await expect(account()).resolves.toEqual(expect.any(String));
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
