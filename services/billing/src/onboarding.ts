import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { Sql } from "@pbx/runtime/database";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { Temporal } from "temporal-polyfill";
import type { Gateway, Payment, Setup } from "./gateway.ts";
import { periodContaining, proratedCents } from "./period.ts";
import { pricing } from "./catalog.ts";

type Status = PublicApiOutputs["account"]["status"];
type Completion = PublicApiOutputs["setupIntents"]["complete"];
interface Account {
  business_id: string;
  status: Status;
  timezone: string;
  gateway_customer_id: string | null;
  customer_create_started_at: string | null;
  setup_intent_id: string | null;
  setup_intent_at: string | null;
  payment_method_id: string | null;
  paid_through: string | null;
}
interface Invoice {
  id: string;
  business_id: string;
  status: "open" | "paid" | "void";
  gateway_customer_id: string;
  setup_intent_id: string;
  payment_method_id: string;
  payment_intent_id: string | null;
  payment_create_started_at: string | null;
  total_cents: number;
  created_at: string;
  period_end: string;
}
const grace = 24 * 60 * 60 * 1000;
const retryError = () =>
  new ORPCError("SERVICE_UNAVAILABLE", {
    message: "Payment state could not be established; retry reconciliation later.",
  });

export class Billing {
  private resuming = false;
  constructor(
    private sql: Sql,
    private gateway: Gateway,
    private publishableKey: string,
    private business: (id: string) => Promise<{ timezone: string }>,
    private now = () => new Date(),
  ) {}

  private async stored(businessId: string) {
    const [row] = await this.sql<
      Account[]
    >`SELECT * FROM billing.accounts WHERE business_id = ${businessId}`;
    return row;
  }
  private status(row: Account): Status {
    return row.paid_through && this.now().getTime() >= new Date(row.paid_through).getTime() + grace
      ? "past_due"
      : row.status;
  }
  async accountStatus(businessId: string): Promise<Status> {
    const row = await this.stored(businessId);
    return row ? this.status(row) : "pending";
  }
  async account(businessId: string): Promise<PublicApiOutputs["account"]> {
    const row = await this.stored(businessId);
    return {
      businessId,
      status: row ? this.status(row) : "pending",
      timezone: row?.timezone ?? (await this.business(businessId)).timezone,
    };
  }

  async setup(
    businessId: string,
    replace = false,
  ): Promise<PublicApiOutputs["setupIntents"]["create"]> {
    try {
      let row = await this.stored(businessId);
      if (!row) {
        const { timezone } = await this.business(businessId);
        await this.sql`INSERT INTO billing.accounts (business_id, status, timezone)
          VALUES (${businessId}, 'pending', ${timezone}) ON CONFLICT DO NOTHING`;
        row = await this.stored(businessId);
      }
      if (!row) throw retryError();
      if (!row.gateway_customer_id) {
        // A persisted claim survives a crash before/after I/O; an empty lookup never licenses replay.
        const claim = await this
          .sql`UPDATE billing.accounts SET customer_create_started_at = ${this.now().toISOString()}
          WHERE business_id = ${businessId} AND customer_create_started_at IS NULL
          AND gateway_customer_id IS NULL RETURNING business_id`;
        const customer = claim.length
          ? await this.gateway.createCustomer(businessId)
          : await this.gateway.findCustomer(businessId);
        if (!customer || customer.metadata.business_id !== businessId) throw retryError();
        await this.sql`UPDATE billing.accounts SET gateway_customer_id = ${customer.id}
          WHERE business_id = ${businessId} AND gateway_customer_id IS NULL`;
        row = await this.stored(businessId);
      }
      if (!row?.gateway_customer_id) throw retryError();
      if (row.setup_intent_id && !replace) {
        const current = await this.gateway.getSetup(row.setup_intent_id);
        this.checkSetup(current, row);
        if (current.status !== "canceled") return this.setupResult(current);
      }
      const expected = row.setup_intent_id;
      const setup = await this.gateway.createSetup(row.gateway_customer_id);
      this.checkSetup(setup, row);
      const won = await this.sql`UPDATE billing.accounts SET setup_intent_id = ${setup.id},
        setup_intent_at = ${this.now().toISOString()}, next_check_at = ${this.now().toISOString()}
        WHERE business_id = ${businessId} AND setup_intent_id IS NOT DISTINCT FROM ${expected}
        RETURNING business_id`;
      if (won.length) return this.setupResult(setup);
      row = await this.stored(businessId);
      if (!row?.setup_intent_id) throw retryError();
      const winner = await this.gateway.getSetup(row.setup_intent_id);
      this.checkSetup(winner, row);
      return this.setupResult(winner);
    } catch {
      throw retryError();
    }
  }
  private setupResult(setup: Setup) {
    if (!setup.client_secret) throw retryError();
    return {
      setupIntentId: setup.id,
      clientSecret: setup.client_secret,
      publishableKey: this.publishableKey,
    };
  }
  private checkSetup(setup: Setup, row: Account) {
    if (setup.customer !== row.gateway_customer_id || setup.usage !== "off_session")
      throw retryError();
  }
  private async verified(row: Account, stopCanceled = false): Promise<Setup | null> {
    if (!row.setup_intent_id) return null;
    const setup = await this.gateway.getSetup(row.setup_intent_id);
    if (setup.id !== row.setup_intent_id) throw retryError();
    this.checkSetup(setup, row);
    if (setup.status !== "succeeded") {
      if (setup.status === "canceled" && stopCanceled) {
        const deadline = row.paid_through
          ? new Date(new Date(row.paid_through).getTime() + grace)
          : null;
        await this.sql`UPDATE billing.accounts SET setup_intent_at = NULL,
          next_check_at = ${deadline && deadline > this.now() ? deadline.toISOString() : null}
          WHERE business_id = ${row.business_id} AND setup_intent_id = ${setup.id}`;
      }
      return null;
    }
    if (!setup.payment_method) throw retryError();
    const method = await this.gateway.getMethod(setup.payment_method);
    if (method.id !== setup.payment_method || method.customer !== row.gateway_customer_id)
      throw retryError();
    return setup;
  }
  private async schedule(row: Account, at: Date | null) {
    await this.sql`UPDATE billing.accounts SET next_check_at = ${at?.toISOString() ?? null}
      WHERE business_id = ${row.business_id} AND setup_intent_id IS NOT DISTINCT FROM ${row.setup_intent_id}`;
  }
  private async open(businessId: string) {
    const [invoice] = await this.sql<Invoice[]>`SELECT * FROM billing.invoices
      WHERE business_id = ${businessId} AND kind = 'signup' AND status = 'open'`;
    return invoice;
  }
  private stale(invoice: Invoice) {
    return (
      this.now().getTime() - new Date(invoice.created_at).getTime() > 600_000 ||
      this.now() >= new Date(invoice.period_end)
    );
  }
  private checkPayment(payment: Payment, invoice: Invoice) {
    if (
      (invoice.payment_intent_id && payment.id !== invoice.payment_intent_id) ||
      payment.customer !== invoice.gateway_customer_id ||
      payment.amount !== invoice.total_cents ||
      payment.currency !== "usd" ||
      (payment.payment_method ?? payment.last_payment_error?.payment_method) !==
        invoice.payment_method_id ||
      payment.metadata.invoice_id !== invoice.id
    )
      throw retryError();
  }
  private async settle(invoice: Invoice) {
    await this.sql.begin(async (tx) => {
      const paid =
        await tx`UPDATE billing.invoices SET status = 'paid', paid_at = ${this.now().toISOString()}
        WHERE id = ${invoice.id} AND status = 'open' RETURNING id`;
      if (!paid.length) return;
      const deadline = new Date(new Date(invoice.period_end).getTime() + grace);
      const status = this.now() >= deadline ? "past_due" : "active";
      await tx`UPDATE billing.accounts SET status = ${status}, paid_through = ${invoice.period_end},
        next_check_at = CASE WHEN setup_intent_at IS NOT NULL THEN ${this.now().toISOString()}::timestamptz
          ELSE ${status === "active" ? deadline.toISOString() : null}::timestamptz END
        WHERE business_id = ${invoice.business_id}`;
    });
  }
  private async void(invoice: Invoice, declined: boolean) {
    await this.sql.begin(async (tx) => {
      const changed = await tx`UPDATE billing.invoices SET status = 'void'
        WHERE id = ${invoice.id} AND status = 'open' RETURNING id`;
      if (changed.length && declined)
        await tx`UPDATE billing.accounts SET setup_intent_id = NULL,
        setup_intent_at = NULL, next_check_at = NULL WHERE business_id = ${invoice.business_id}
        AND setup_intent_id = ${invoice.setup_intent_id}`;
    });
  }
  private async freeze(row: Account, setup: Setup): Promise<void> {
    await this.sql.begin(async (tx) => {
      const [current] = await tx<Account[]>`SELECT * FROM billing.accounts
        WHERE business_id = ${row.business_id} FOR UPDATE`;
      if (!current || current.setup_intent_id !== setup.id) return;
      const existing =
        await tx`SELECT id FROM billing.invoices WHERE business_id = ${row.business_id}
        AND kind = 'signup' AND status <> 'void'`;
      if (existing.length) return;
      const at = Temporal.Instant.from(this.now().toISOString());
      const period = periodContaining(at, row.timezone, at);
      const total = proratedCents(pricing.plan.price, at, period);
      const id = randomUUID();
      await tx`INSERT INTO billing.invoices (id, business_id, kind, period_start, period_end, created_at,
        total_cents, status, gateway_customer_id, setup_intent_id, payment_method_id)
        VALUES (${id}, ${row.business_id}, 'signup', ${period.start.toString()}, ${period.end.toString()},
          ${at.toString()}, ${total}, 'open', ${row.gateway_customer_id}, ${setup.id}, ${setup.payment_method})`;
      await tx`INSERT INTO billing.invoice_lines (invoice_id, position, description, quantity, unit_price, amount_cents)
        VALUES (${id}, 0, 'Base plan - prorated signup', '1', ${pricing.plan.price}, ${total})`;
      // Null means this setup was applied; retain its ID for reload and stale-path protection.
      await tx`UPDATE billing.accounts SET payment_method_id = ${setup.payment_method}, setup_intent_at = NULL
        WHERE business_id = ${row.business_id} AND setup_intent_id = ${setup.id}`;
    });
  }
  private async paidCard(row: Account) {
    // Financial expiry must not depend on completion or availability of a replacement setup.
    await this.sql`UPDATE billing.accounts SET status = 'past_due'
      WHERE business_id = ${row.business_id} AND paid_through + interval '24 hours' <= ${this.now().toISOString()}`;
    if (row.setup_intent_at && row.setup_intent_id) {
      const setup = await this.verified(row, true);
      if (!setup) return;
      await this
        .sql`UPDATE billing.accounts SET payment_method_id = ${setup.payment_method}, setup_intent_at = NULL
        WHERE business_id = ${row.business_id} AND setup_intent_id = ${setup.id}`;
    }
    const deadline = row.paid_through
      ? new Date(new Date(row.paid_through).getTime() + grace)
      : null;
    await this.sql`UPDATE billing.accounts SET status = CASE
        WHEN paid_through IS NOT NULL AND paid_through + interval '24 hours' <= ${this.now().toISOString()} THEN 'past_due'::billing.account_status
        ELSE status END, next_check_at = ${deadline && deadline > this.now() ? deadline.toISOString() : null}
      WHERE business_id = ${row.business_id} AND setup_intent_id IS NOT DISTINCT FROM ${row.setup_intent_id}
      AND setup_intent_at IS NULL`;
  }

  async complete(businessId: string, setupId: string): Promise<Completion> {
    const row = await this.stored(businessId);
    if (!row || row.setup_intent_id !== setupId)
      return { status: row ? this.status(row) : "pending" };
    await this.schedule(row, new Date(this.now().getTime() + 15_000));
    try {
      return await this.advance(row);
    } catch {
      await this.schedule(row, new Date(this.now().getTime() + 60_000));
      throw retryError();
    }
  }
  private async advance(row: Account): Promise<Completion> {
    let invoice = await this.open(row.business_id);
    if (!invoice) {
      const paid = await this
        .sql`SELECT id FROM billing.invoices WHERE business_id = ${row.business_id}
        AND kind = 'signup' AND status = 'paid'`;
      if (paid.length) {
        await this.paidCard(row);
        return { status: (await this.account(row.business_id)).status };
      }
      const setup = await this.verified(row, true);
      if (!setup) return { status: this.status(row) };
      await this.freeze(row, setup);
      invoice = await this.open(row.business_id);
      if (!invoice) return { status: (await this.account(row.business_id)).status };
    }
    let payment: Payment | null = invoice.payment_intent_id
      ? await this.gateway.getPayment(invoice.payment_intent_id)
      : null;
    if (payment) this.checkPayment(payment, invoice);
    if (payment?.status === "succeeded") {
      await this.settle(invoice);
      return { status: (await this.account(row.business_id)).status };
    }
    const replacement =
      row.setup_intent_id !== invoice.setup_intent_id ? await this.verified(row) : null;
    if (!payment && invoice.payment_create_started_at) {
      payment = await this.gateway.findPayment(invoice.gateway_customer_id, invoice.id);
      if (!payment) throw retryError();
      this.checkPayment(payment, invoice);
    }
    if (!payment && (this.stale(invoice) || replacement)) {
      const voided = await this.sql`UPDATE billing.invoices SET status = 'void'
        WHERE id = ${invoice.id} AND status = 'open' AND payment_create_started_at IS NULL RETURNING id`;
      if (voided.length) return this.advance(row);
      throw retryError();
    }
    if (!payment) {
      const claim = await this
        .sql`UPDATE billing.invoices SET payment_create_started_at = ${this.now().toISOString()}
        WHERE id = ${invoice.id} AND status = 'open' AND payment_create_started_at IS NULL RETURNING id`;
      if (!claim.length) throw retryError();
      payment = await this.gateway.createPayment(invoice);
      this.checkPayment(payment, invoice);
    }
    if (!invoice.payment_intent_id) {
      await this.sql`UPDATE billing.invoices SET payment_intent_id = ${payment.id}
        WHERE id = ${invoice.id} AND status = 'open' AND payment_intent_id IS NULL`;
      invoice = await this.open(row.business_id);
      if (!invoice?.payment_intent_id)
        return { status: (await this.account(row.business_id)).status };
      payment = await this.gateway.getPayment(invoice.payment_intent_id);
      this.checkPayment(payment, invoice);
    }
    if (payment.status === "succeeded") {
      await this.settle(invoice);
      return { status: (await this.account(row.business_id)).status };
    }
    const declined = payment.last_payment_error?.code === "card_declined";
    if (payment.status === "processing") return { status: this.status(row) };
    if (
      !["requires_confirmation", "requires_action", "requires_payment_method", "canceled"].includes(
        payment.status,
      )
    )
      throw retryError();
    if (this.stale(invoice) || replacement || declined || payment.status === "canceled") {
      if (payment.status !== "canceled") {
        try {
          await this.gateway.cancelPayment(payment.id);
        } catch {
          /* GET decides, not the failed command. */
        }
        payment = await this.gateway.getPayment(payment.id);
        this.checkPayment(payment, invoice);
      }
      if (payment.status === "succeeded") {
        await this.settle(invoice);
        return { status: (await this.account(row.business_id)).status };
      }
      if (payment.status !== "canceled") return { status: this.status(row) };
      await this.void(invoice, declined);
      const current = await this.stored(row.business_id);
      if (declined && current?.setup_intent_id === null)
        return { status: this.status(current), nextAction: { type: "new_card" } };
      if (!current || current.setup_intent_id !== row.setup_intent_id)
        return { status: current ? this.status(current) : "pending" };
      return this.advance(current);
    }
    if (payment.status === "requires_confirmation") {
      const current = await this.open(row.business_id);
      if (!current || this.stale(current))
        return { status: (await this.account(row.business_id)).status };
      try {
        await this.gateway.confirmPayment(payment.id, invoice.id);
      } catch {
        /* Reconcile 402s and timeouts alike. */
      }
      payment = await this.gateway.getPayment(payment.id);
      this.checkPayment(payment, invoice);
      if (payment.status === "succeeded") {
        await this.settle(invoice);
        return { status: (await this.account(row.business_id)).status };
      }
      if (
        payment.status === "requires_payment_method" &&
        payment.last_payment_error?.code === "card_declined"
      )
        return this.advance(row);
    }
    if (
      payment.status === "requires_action" ||
      (payment.status === "requires_payment_method" &&
        payment.last_payment_error?.code === "authentication_required")
    ) {
      const current = await this.stored(row.business_id);
      if (current?.setup_intent_id !== row.setup_intent_id || this.stale(invoice))
        return { status: current ? this.status(current) : "pending" };
      if (!payment.client_secret) throw retryError();
      return {
        status: this.status(current),
        nextAction: {
          type: "authenticate",
          clientSecret: payment.client_secret,
          paymentMethodId: invoice.payment_method_id,
        },
      };
    }
    if (
      !["processing", "requires_payment_method", "requires_confirmation"].includes(payment.status)
    )
      throw retryError();
    return { status: (await this.account(row.business_id)).status };
  }

  async resume(): Promise<void> {
    if (this.resuming) return;
    this.resuming = true;
    try {
      const rows = await this.sql<
        Account[]
      >`UPDATE billing.accounts SET next_check_at = ${new Date(this.now().getTime() + 15_000).toISOString()}
        WHERE business_id IN (SELECT business_id FROM billing.accounts
          WHERE next_check_at <= ${this.now().toISOString()} ORDER BY next_check_at LIMIT 25 FOR UPDATE SKIP LOCKED)
        RETURNING *`;
      let index = 0;
      await Promise.all(
        Array.from({ length: 2 }, async () => {
          while (index < rows.length) {
            const row = rows[index++];
            if (!row) break;
            try {
              if (row.setup_intent_id) await this.complete(row.business_id, row.setup_intent_id);
              else await this.paidCard(row);
            } catch {
              console.error("billing_reconciliation_deferred", { businessId: row.business_id });
            }
          }
        }),
      );
    } finally {
      this.resuming = false;
    }
  }
}
