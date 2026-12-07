import { randomUUID } from "node:crypto";
import { ORPCError } from "@orpc/server";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { and, eq, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { Temporal } from "temporal-polyfill";
import type { Gateway, Payment, PaymentInput, Setup } from "./gateway.ts";
import { pastDueGrace, periodContaining, proratedCents } from "./period.ts";
import { currentPrices, pricesByVersion } from "./prices.ts";
import { grantCredit, topUpCents } from "./credit.ts";
import { Decimal } from "./decimal.ts";
import {
  accounts,
  billingCycles,
  invoiceLines,
  invoices,
  subscriptionItems,
  subscriptionPeriods,
} from "./schema.ts";
import { logger } from "@pbx/runtime/log";

type Status = PublicApiOutputs["account"]["status"];
type Completion = PublicApiOutputs["setupIntents"]["complete"];
type Account = typeof accounts.$inferSelect;
type Invoice = typeof invoices.$inferSelect;
const retryError = (cause?: unknown) =>
  new ORPCError("SERVICE_UNAVAILABLE", {
    message: "Payment state could not be established; retry reconciliation later.",
    cause,
  });
const setupIs = (id: string | null) =>
  id === null ? isNull(accounts.setupIntentId) : eq(accounts.setupIntentId, id);
const signup = (businessId: string) =>
  and(eq(invoices.businessId, businessId), eq(invoices.kind, "signup"));

export class Billing {
  constructor(
    private db: PostgresJsDatabase,
    private gateway: Gateway,
    private publishableKey: string,
    private business: (id: string) => Promise<{ timezone: string }>,
    private now = () => new Date(),
    private changed?: (businessId: string) => Promise<void>,
  ) {}

  private async stored(businessId: string): Promise<Account | undefined> {
    const [row] = await this.db.select().from(accounts).where(eq(accounts.businessId, businessId));
    return row;
  }
  private status(row: Account): Status {
    return row.paidThrough && this.now().getTime() >= row.paidThrough.getTime() + pastDueGrace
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
      creditBalanceCents: row?.creditCents ?? "0",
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
        await this.db
          .insert(accounts)
          .values({ businessId, status: "pending", timezone })
          .onConflictDoNothing();
        row = await this.stored(businessId);
      }
      if (!row) throw retryError();
      if (!row.gatewayCustomerId) {
        // A persisted claim marks that a create may have reached the gateway. When the lookup then
        // finds nothing, the create is re-sent with the same idempotency key: the gateway returns
        // the original customer if the first create did arrive, and makes it once if not.
        const claim = await this.db
          .update(accounts)
          .set({ customerCreateStartedAt: this.now() })
          .where(
            and(
              eq(accounts.businessId, businessId),
              isNull(accounts.customerCreateStartedAt),
              isNull(accounts.gatewayCustomerId),
            ),
          )
          .returning({ businessId: accounts.businessId });
        const customer = claim.length
          ? await this.gateway.createCustomer(businessId)
          : ((await this.gateway.findCustomer(businessId)) ??
            (await this.gateway.createCustomer(businessId)));
        if (!customer || customer.metadata.business_id !== businessId) throw retryError();
        await this.db
          .update(accounts)
          .set({ gatewayCustomerId: customer.id })
          .where(and(eq(accounts.businessId, businessId), isNull(accounts.gatewayCustomerId)));
        row = await this.stored(businessId);
      }
      if (!row?.gatewayCustomerId) throw retryError();
      if (row.setupIntentId && !replace) {
        const current = await this.gateway.getSetup(row.setupIntentId);
        this.checkSetup(current, row);
        if (current.status !== "canceled") return this.setupResult(current);
      }
      const expected = row.setupIntentId;
      const setup = await this.gateway.createSetup(row.gatewayCustomerId);
      this.checkSetup(setup, row);
      const won = await this.db
        .update(accounts)
        .set({ setupIntentId: setup.id, setupIntentAt: this.now(), nextCheckAt: this.now() })
        .where(and(eq(accounts.businessId, businessId), setupIs(expected)))
        .returning({ businessId: accounts.businessId });
      if (won.length) return this.setupResult(setup);
      row = await this.stored(businessId);
      if (!row?.setupIntentId) throw retryError();
      const winner = await this.gateway.getSetup(row.setupIntentId);
      this.checkSetup(winner, row);
      return this.setupResult(winner);
    } catch (error) {
      throw retryError(error);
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
    if (setup.customer !== row.gatewayCustomerId || setup.usage !== "off_session")
      throw retryError();
  }
  private async verified(row: Account, stopCanceled = false): Promise<Setup | null> {
    if (!row.setupIntentId) return null;
    const setup = await this.gateway.getSetup(row.setupIntentId);
    if (setup.id !== row.setupIntentId) throw retryError();
    this.checkSetup(setup, row);
    if (setup.status !== "succeeded") {
      if (setup.status === "canceled" && stopCanceled) {
        await this.db
          .update(accounts)
          .set({ setupIntentAt: null, nextCheckAt: this.deadline(row) })
          .where(
            and(eq(accounts.businessId, row.businessId), eq(accounts.setupIntentId, setup.id)),
          );
      }
      return null;
    }
    if (!setup.payment_method) throw retryError();
    const method = await this.gateway.getMethod(setup.payment_method);
    if (method.id !== setup.payment_method || method.customer !== row.gatewayCustomerId)
      throw retryError();
    return setup;
  }
  /** The future past-due deadline to check at, if any. */
  private deadline(row: Account) {
    const deadline = row.paidThrough ? new Date(row.paidThrough.getTime() + pastDueGrace) : null;
    return deadline && deadline > this.now() ? deadline : null;
  }
  private async schedule(row: Account, at: Date | null) {
    await this.db
      .update(accounts)
      .set({ nextCheckAt: at })
      .where(and(eq(accounts.businessId, row.businessId), setupIs(row.setupIntentId)));
  }
  private async open(businessId: string): Promise<Invoice | undefined> {
    const [invoice] = await this.db
      .select()
      .from(invoices)
      .where(and(signup(businessId), eq(invoices.status, "open")));
    return invoice;
  }
  private paymentInput(invoice: Invoice): PaymentInput {
    return {
      id: invoice.id,
      gateway_customer_id: invoice.gatewayCustomerId,
      payment_method_id: invoice.paymentMethodId,
      total_cents: invoice.totalCents,
    };
  }
  private stale(invoice: Invoice) {
    return (
      this.now().getTime() - invoice.createdAt.getTime() > 600_000 ||
      this.now() >= invoice.periodEnd
    );
  }
  private checkPayment(payment: Payment, invoice: Invoice) {
    if (
      (invoice.paymentIntentId && payment.id !== invoice.paymentIntentId) ||
      payment.customer !== invoice.gatewayCustomerId ||
      payment.amount !== invoice.totalCents ||
      payment.currency !== "usd" ||
      (payment.payment_method ?? payment.last_payment_error?.payment_method) !==
        invoice.paymentMethodId ||
      payment.metadata.invoice_id !== invoice.id
    )
      throw retryError();
  }
  private async settle(invoice: Invoice) {
    await this.db.transaction(async (tx) => {
      const paid = await tx
        .update(invoices)
        .set({ status: "paid", paidAt: this.now() })
        .where(and(eq(invoices.id, invoice.id), eq(invoices.status, "open")))
        .returning({ id: invoices.id });
      if (!paid.length) return;
      await grantCredit(tx, invoice.id);
      if (invoice.priceListVersion === null)
        throw new Error("Signup invoice has no price list version");
      // The price list the customer was charged, even if prices changed since.
      const { prices } = await pricesByVersion(tx, invoice.priceListVersion);
      const deadline = new Date(invoice.periodEnd.getTime() + pastDueGrace);
      const status = this.now() >= deadline ? "past_due" : "active";
      const later = status === "active" ? deadline.toISOString() : null;
      await tx
        .update(accounts)
        .set({
          status,
          policyPublished: false,
          paidThrough: invoice.periodEnd,
          signedUpAt: sql`coalesce(${accounts.signedUpAt}, ${invoice.createdAt.toISOString()}::timestamptz)`,
          nextBillingAt: sql`coalesce(${accounts.nextBillingAt}, ${invoice.periodEnd.toISOString()}::timestamptz)`,
          // Decided in the UPDATE so a concurrently started setup is never left unscheduled.
          nextCheckAt: sql`CASE WHEN ${accounts.setupIntentAt} IS NOT NULL
            THEN ${this.now().toISOString()}::timestamptz ELSE ${later}::timestamptz END`,
        })
        .where(eq(accounts.businessId, invoice.businessId));
      await tx
        .insert(subscriptionItems)
        .values({
          id: invoice.id,
          businessId: invoice.businessId,
          product: "plan",
          resourceRef: "plan",
          quantity: 1,
          unitPrice: prices.plan.price,
          initialInvoiceId: invoice.id,
          effectiveAt: invoice.createdAt,
          periodStart: invoice.periodStart,
          periodEnd: invoice.periodEnd,
          includedExtensions: prices.plan.includedExtensions,
          includedUsMinutes: prices.plan.includedUsMinutes,
        })
        .onConflictDoNothing();
      await tx
        .insert(subscriptionPeriods)
        .values({
          subscriptionId: invoice.id,
          periodStart: invoice.periodStart,
          periodEnd: invoice.periodEnd,
          invoiceId: invoice.id,
        })
        .onConflictDoNothing();
    });
    await this.changed?.(invoice.businessId);
  }
  private async void(invoice: Invoice, declined: boolean) {
    await this.db.transaction(async (tx) => {
      const changed = await tx
        .update(invoices)
        .set({ status: "void" })
        .where(and(eq(invoices.id, invoice.id), eq(invoices.status, "open")))
        .returning({ id: invoices.id });
      if (changed.length && declined)
        await tx
          .update(accounts)
          .set({ setupIntentId: null, setupIntentAt: null, nextCheckAt: null })
          .where(
            and(
              eq(accounts.businessId, invoice.businessId),
              eq(accounts.setupIntentId, invoice.setupIntentId),
            ),
          );
    });
  }
  private async freeze(row: Account, setup: Setup): Promise<void> {
    if (!setup.payment_method) throw retryError();
    const paymentMethodId = setup.payment_method;
    await this.db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(accounts)
        .where(eq(accounts.businessId, row.businessId))
        .for("update");
      if (!current || current.setupIntentId !== setup.id) return;
      const existing = await tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(and(signup(row.businessId), ne(invoices.status, "void")));
      if (existing.length) return;
      const at = Temporal.Instant.from(this.now().toISOString());
      const period = periodContaining(at, row.timezone, at);
      const priceList = await currentPrices(tx, new Date(at.epochMilliseconds));
      const plan = proratedCents(priceList.prices.plan.price, at, period);
      // No extensions exist before signup is paid, so the top-up is charged once.
      const { prepaid } = priceList.prices;
      const credit = prepaid ? topUpCents(prepaid, 0) : "0";
      const total = new Decimal(plan).plus(credit).toString();
      const id = randomUUID();
      await tx.insert(invoices).values({
        id,
        businessId: row.businessId,
        kind: "signup",
        periodStart: new Date(period.start.epochMilliseconds),
        periodEnd: new Date(period.end.epochMilliseconds),
        createdAt: new Date(at.epochMilliseconds),
        totalCents: sql`${total}`,
        exactAmountCents: total,
        status: "open",
        gatewayCustomerId: row.gatewayCustomerId!,
        setupIntentId: setup.id,
        paymentMethodId,
        priceListVersion: priceList.version,
        creditCents: credit,
      });
      await tx.insert(invoiceLines).values([
        {
          invoiceId: id,
          position: 0,
          description: "Base plan - prorated signup",
          quantity: "1",
          unitPrice: priceList.prices.plan.price,
          amountCents: plan,
        },
        ...(prepaid
          ? [
              {
                invoiceId: id,
                position: 1,
                description: "Prepaid usage credit",
                quantity: "1",
                unitPrice: new Decimal(credit).div("100").toString(),
                amountCents: credit,
              },
            ]
          : []),
      ]);
      // Null means this setup was applied; retain its ID for reload and stale-path protection.
      await tx
        .update(accounts)
        .set({ paymentMethodId, setupIntentAt: null })
        .where(and(eq(accounts.businessId, row.businessId), eq(accounts.setupIntentId, setup.id)));
    });
  }
  private async paidCard(row: Account) {
    const expired = lte(accounts.paidThrough, new Date(this.now().getTime() - pastDueGrace));
    // Financial expiry must not depend on completion or availability of a replacement setup.
    await this.db
      .update(accounts)
      .set({ status: "past_due", policyPublished: false })
      .where(
        and(eq(accounts.businessId, row.businessId), expired, ne(accounts.status, "past_due")),
      );
    if (row.setupIntentAt && row.setupIntentId) {
      const setup = await this.verified(row, true);
      if (!setup) return;
      await this.db.transaction(async (tx) => {
        const changed = await tx
          .update(accounts)
          .set({ paymentMethodId: setup.payment_method, setupIntentAt: null })
          .where(and(eq(accounts.businessId, row.businessId), eq(accounts.setupIntentId, setup.id)))
          .returning({ id: accounts.businessId });
        if (changed.length)
          await tx
            .update(billingCycles)
            .set({ nextAttemptAt: this.now() })
            .where(eq(billingCycles.businessId, row.businessId));
      });
      await this.changed?.(row.businessId);
    }
    await this.db
      .update(accounts)
      .set({
        status: sql`CASE WHEN ${expired} THEN 'past_due'::billing.account_status ELSE ${accounts.status} END`,
        nextCheckAt: this.deadline(row),
      })
      .where(
        and(
          eq(accounts.businessId, row.businessId),
          setupIs(row.setupIntentId),
          isNull(accounts.setupIntentAt),
        ),
      );
  }

  async complete(businessId: string, setupId: string): Promise<Completion> {
    const row = await this.stored(businessId);
    if (!row || row.setupIntentId !== setupId)
      return { status: row ? this.status(row) : "pending" };
    await this.schedule(row, new Date(this.now().getTime() + 15_000));
    try {
      return await this.advance(row);
    } catch (error) {
      await this.schedule(row, new Date(this.now().getTime() + 60_000));
      throw retryError(error);
    }
  }
  private async advance(row: Account): Promise<Completion> {
    let invoice = await this.open(row.businessId);
    if (!invoice) {
      const paid = await this.db
        .select({ id: invoices.id })
        .from(invoices)
        .where(and(signup(row.businessId), eq(invoices.status, "paid")));
      if (paid.length) {
        await this.paidCard(row);
        return { status: (await this.account(row.businessId)).status };
      }
      const setup = await this.verified(row, true);
      if (!setup) return { status: this.status(row) };
      await this.freeze(row, setup);
      invoice = await this.open(row.businessId);
      if (!invoice) return { status: (await this.account(row.businessId)).status };
    }
    if (invoice.totalCents === 0 && !invoice.paymentIntentId && !invoice.paymentCreateStartedAt) {
      await this.settle(invoice);
      return { status: (await this.account(row.businessId)).status };
    }
    let payment: Payment | null = invoice.paymentIntentId
      ? await this.gateway.getPayment(invoice.paymentIntentId)
      : null;
    if (payment) this.checkPayment(payment, invoice);
    if (payment?.status === "succeeded") {
      await this.settle(invoice);
      return { status: (await this.account(row.businessId)).status };
    }
    const replacement =
      row.setupIntentId !== invoice.setupIntentId ? await this.verified(row) : null;
    if (!payment && invoice.paymentCreateStartedAt) {
      // As with the customer: re-send a create the gateway never recorded, with the same
      // idempotency key, so the invoice cannot stay claimed with no payment forever.
      payment =
        (await this.gateway.findPayment(invoice.gatewayCustomerId, invoice.id)) ??
        (await this.gateway.createPayment(this.paymentInput(invoice)));
      this.checkPayment(payment, invoice);
    }
    const unclaimed = and(
      eq(invoices.id, invoice.id),
      eq(invoices.status, "open"),
      isNull(invoices.paymentCreateStartedAt),
    );
    if (!payment && (this.stale(invoice) || replacement)) {
      const voided = await this.db
        .update(invoices)
        .set({ status: "void" })
        .where(unclaimed)
        .returning({ id: invoices.id });
      if (voided.length) return this.advance(row);
      throw retryError();
    }
    if (!payment) {
      const claim = await this.db
        .update(invoices)
        .set({ paymentCreateStartedAt: this.now() })
        .where(unclaimed)
        .returning({ id: invoices.id });
      if (!claim.length) throw retryError();
      payment = await this.gateway.createPayment(this.paymentInput(invoice));
      this.checkPayment(payment, invoice);
    }
    if (!invoice.paymentIntentId) {
      await this.db
        .update(invoices)
        .set({ paymentIntentId: payment.id })
        .where(
          and(
            eq(invoices.id, invoice.id),
            eq(invoices.status, "open"),
            isNull(invoices.paymentIntentId),
          ),
        );
      invoice = await this.open(row.businessId);
      if (!invoice?.paymentIntentId) return { status: (await this.account(row.businessId)).status };
      payment = await this.gateway.getPayment(invoice.paymentIntentId);
      this.checkPayment(payment, invoice);
    }
    if (payment.status === "succeeded") {
      await this.settle(invoice);
      return { status: (await this.account(row.businessId)).status };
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
        return { status: (await this.account(row.businessId)).status };
      }
      if (payment.status !== "canceled") return { status: this.status(row) };
      await this.void(invoice, declined);
      const current = await this.stored(row.businessId);
      if (declined && current?.setupIntentId === null)
        return { status: this.status(current), nextAction: { type: "new_card" } };
      if (!current || current.setupIntentId !== row.setupIntentId)
        return { status: current ? this.status(current) : "pending" };
      return this.advance(current);
    }
    if (payment.status === "requires_confirmation") {
      const current = await this.open(row.businessId);
      if (!current || this.stale(current))
        return { status: (await this.account(row.businessId)).status };
      try {
        await this.gateway.confirmPayment(payment.id, invoice.id);
      } catch {
        /* Reconcile 402s and timeouts alike. */
      }
      payment = await this.gateway.getPayment(payment.id);
      this.checkPayment(payment, invoice);
      if (payment.status === "succeeded") {
        await this.settle(invoice);
        return { status: (await this.account(row.businessId)).status };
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
      const current = await this.stored(row.businessId);
      if (current?.setupIntentId !== row.setupIntentId || this.stale(invoice))
        return { status: current ? this.status(current) : "pending" };
      if (!payment.client_secret) throw retryError();
      return {
        status: this.status(current),
        nextAction: {
          type: "authenticate",
          clientSecret: payment.client_secret,
          paymentMethodId: invoice.paymentMethodId,
        },
      };
    }
    if (
      !["processing", "requires_payment_method", "requires_confirmation"].includes(payment.status)
    )
      throw retryError();
    return { status: (await this.account(row.businessId)).status };
  }

  async resume(): Promise<void> {
    const due = this.db
      .select({ businessId: accounts.businessId })
      .from(accounts)
      .where(lte(accounts.nextCheckAt, this.now()))
      .orderBy(accounts.nextCheckAt)
      .limit(25)
      .for("update", { skipLocked: true });
    const rows = await this.db
      .update(accounts)
      .set({ nextCheckAt: new Date(this.now().getTime() + 15_000) })
      .where(inArray(accounts.businessId, due))
      .returning();
    let index = 0;
    await Promise.all(
      Array.from({ length: 2 }, async () => {
        while (index < rows.length) {
          const row = rows[index++];
          if (!row) break;
          try {
            if (row.setupIntentId) await this.complete(row.businessId, row.setupIntentId);
            else await this.paidCard(row);
          } catch (error) {
            logger.error(
              { err: error, businessId: row.businessId },
              "billing_reconciliation_deferred",
            );
          }
        }
      }),
    );
  }
}
