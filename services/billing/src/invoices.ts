import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, or } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import {
  type CreateInvoiceInput,
  invoiceItemCursor,
  invoiceItemsFirstPage,
  type PublicApiOutputs,
} from "@pbx/contracts/api";
import { requiredEnv } from "@pbx/runtime/http";
import { Decimal } from "./decimal.ts";
import { chargeableNow, periodDates } from "./period.ts";
import { checkIntent, paymentGateway } from "./gateway.ts";
import {
  accounts,
  billingCycles,
  invoices,
  invoiceLines,
  paymentAttempts,
  subscriptionItems,
  type Database,
  type Transaction,
} from "./schema.ts";
import { settledAccount } from "./account.ts";
import { grantCredit } from "./credit.ts";
import { logger } from "@pbx/runtime/log";

/**
 * Lines the caller appends after the invoice commits, in chunks, so an invoice can itemize any
 * number of rows without one long transaction. Their amounts sum to `exactAmountCents`; the
 * invoice stays `itemizing` until the caller has written them.
 */
export type PendingLines = { exactAmountCents: string };

export function invoiceTotal(amounts: string[]) {
  const exact = amounts.reduce((total, amount) => total.plus(amount), new Decimal("0"));
  if (exact.lt("0") || exact.gt("99999999"))
    throw new ORPCError("BAD_REQUEST", { message: "Invoice amount exceeds payment limits" });
  return {
    exactAmountCents: exact.toString(),
    amountCents: exact.round(0, Decimal.roundDown).toString(),
  };
}

function view(row: typeof invoices.$inferSelect) {
  return {
    id: row.id,
    status: row.status,
    exactAmountCents: row.exactAmountCents,
    amountCents: String(row.totalCents),
    periodStart: row.periodStart.toISOString(),
    periodEnd: row.periodEnd.toISOString(),
    issuedAt: row.createdAt.toISOString(),
    paidAt: row.paidAt?.toISOString() ?? null,
    carriedToInvoiceId: row.carriedToInvoiceId,
    creditCents: row.creditCents,
    usageDeductedCents: row.usageDeductedCents,
  };
}

/** The business's invoice, unless it is a renewal still itemizing its calls. */
const shown = (businessId: string, invoiceId: string) =>
  and(
    eq(invoices.id, invoiceId),
    eq(invoices.businessId, businessId),
    eq(invoices.itemizing, false),
  );

export function invoiceService(
  db: Database,
  completeSignup?: (
    businessId: string,
    setupId: string,
  ) => Promise<PublicApiOutputs["setupIntents"]["complete"]>,
) {
  let gateway: ReturnType<typeof paymentGateway> | undefined;
  const provider = () => (gateway ??= paymentGateway());

  /** The invoice and its payment attempts, without its lines, which may number in the thousands. */
  async function summary(businessId: string, invoiceId: string) {
    const [row] = await db.select().from(invoices).where(shown(businessId, invoiceId));
    if (!row) throw new ORPCError("NOT_FOUND", { message: "Invoice not found" });
    const attempts = await db
      .select({
        id: paymentAttempts.id,
        amountCents: paymentAttempts.amountCents,
        status: paymentAttempts.status,
        createdAt: paymentAttempts.createdAt,
        finishedAt: paymentAttempts.finishedAt,
      })
      .from(paymentAttempts)
      .where(eq(paymentAttempts.invoiceId, invoiceId))
      .orderBy(desc(paymentAttempts.sequence));
    return {
      invoice: view(row),
      attempts: attempts.map((attempt) => ({
        ...attempt,
        createdAt: attempt.createdAt.toISOString(),
        finishedAt: attempt.finishedAt?.toISOString() ?? null,
      })),
    };
  }

  /** Up to `limit` lines after the `cursor` position, in invoice order. */
  async function itemPage(invoiceId: string, limit: number, cursor?: string) {
    let after = -1;
    if (cursor !== undefined) {
      try {
        after = invoiceItemCursor.parse(JSON.parse(Buffer.from(cursor, "base64url").toString()));
      } catch {
        throw new ORPCError("BAD_REQUEST", { message: "Invalid cursor" });
      }
    }
    const rows = await db
      .select({
        position: invoiceLines.position,
        description: invoiceLines.description,
        amountCents: invoiceLines.amountCents,
        sourceRef: invoiceLines.sourceRef,
        sourceInvoiceId: invoiceLines.sourceInvoiceId,
      })
      .from(invoiceLines)
      .where(and(eq(invoiceLines.invoiceId, invoiceId), gt(invoiceLines.position, after)))
      .orderBy(asc(invoiceLines.position))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((row) => ({
        description: row.description,
        amountCents: row.amountCents,
        sourceRef: row.sourceRef,
        sourceInvoiceId: row.sourceInvoiceId,
      })),
      nextCursor:
        rows.length > limit && last
          ? Buffer.from(JSON.stringify(last.position)).toString("base64url")
          : null,
    };
  }

  async function get(businessId: string, invoiceId: string) {
    const [{ invoice, attempts }, { items, nextCursor }] = await Promise.all([
      summary(businessId, invoiceId),
      itemPage(invoiceId, invoiceItemsFirstPage),
    ]);
    return { invoice, items, nextItemsCursor: nextCursor, attempts };
  }

  async function items(businessId: string, invoiceId: string, limit: number, cursor?: string) {
    const [owned] = await db
      .select({ id: invoices.id })
      .from(invoices)
      .where(shown(businessId, invoiceId));
    if (!owned) throw new ORPCError("NOT_FOUND", { message: "Invoice not found" });
    return itemPage(invoiceId, limit, cursor);
  }

  async function finalize(
    tx: Transaction,
    input: Omit<CreateInvoiceInput, "kind"> & { kind?: CreateInvoiceInput["kind"] | "top_up" },
    pending?: PendingLines,
  ) {
    const hash = createHash("sha256")
      .update(JSON.stringify(pending ? [input, pending.exactAmountCents] : input))
      .digest("hex");
    const [stored] = await tx
      .select()
      .from(accounts)
      .where(eq(accounts.businessId, input.businessId))
      .for("update");
    if (!stored) throw new ORPCError("NOT_FOUND", { message: "Billing account not provisioned" });
    const account = settledAccount(stored);
    const [existing] = await tx.select().from(invoices).where(eq(invoices.id, input.requestId));
    if (existing) {
      if (existing.businessId !== input.businessId || existing.requestHash !== hash)
        throw new ORPCError("CONFLICT", { message: "Invoice request ID has different input" });
      return;
    }
    const deferred =
      input.kind === "renewal"
        ? await tx
            .select()
            .from(invoices)
            .where(and(eq(invoices.businessId, input.businessId), eq(invoices.status, "deferred")))
            .orderBy(asc(invoices.createdAt), asc(invoices.id))
        : [];
    const items = [
      ...input.items.map((item) => ({ ...item, sourceInvoiceId: null as string | null })),
      ...deferred.map((invoice) => ({
        description: `Balance from invoice ${invoice.id}`,
        amountCents: invoice.exactAmountCents,
        sourceRef: null,
        sourceInvoiceId: invoice.id,
      })),
    ];
    const totals = invoiceTotal([
      ...items.map((item) => item.amountCents),
      ...(pending ? [pending.exactAmountCents] : []),
    ]);
    const zero = new Decimal(totals.exactAmountCents).eq("0");
    const now = new Date();
    const period = periodDates(account.signedUpAt, account.timezone, now);
    await tx.insert(invoices).values({
      id: input.requestId,
      businessId: input.businessId,
      requestHash: hash,
      exactAmountCents: totals.exactAmountCents,
      totalCents: new Decimal(totals.amountCents).toNumber(),
      kind: input.kind ?? "purchase",
      periodStart: input.periodStart ? new Date(input.periodStart) : period.periodStart,
      periodEnd: input.periodEnd ? new Date(input.periodEnd) : period.periodEnd,
      createdAt: now,
      gatewayCustomerId: account.gatewayCustomerId,
      setupIntentId: account.setupIntentId,
      paymentMethodId: account.paymentMethodId,
      status: zero ? "paid" : chargeableNow(totals.amountCents) ? "open" : "deferred",
      paidAt: zero ? new Date() : null,
      itemizing: pending !== undefined,
    });
    const rows = items.map((item, position) => ({
      ...item,
      invoiceId: input.requestId,
      position,
      quantity: "1",
      unitPrice: new Decimal(item.amountCents).div("100").toString(),
    }));
    for (let offset = 0; offset < rows.length; offset += 500)
      await tx.insert(invoiceLines).values(rows.slice(offset, offset + 500));
    if (deferred.length)
      await tx
        .update(invoices)
        .set({ status: "carried_forward", carriedToInvoiceId: input.requestId })
        .where(
          inArray(
            invoices.id,
            deferred.map((row) => row.id),
          ),
        );
    await tx
      .update(accounts)
      .set({ policyPublished: false })
      .where(eq(accounts.businessId, input.businessId));
  }

  async function create(input: CreateInvoiceInput) {
    await db.transaction((tx) => finalize(tx, input));
    return get(input.businessId, input.requestId);
  }

  type CollectOptions = { retryFailed?: boolean; authenticate?: boolean };
  type NextAction = PublicApiOutputs["invoices"]["pay"]["nextAction"];

  /** Charges an open invoice and returns any step the customer must take to finish paying it. */
  async function charge(
    businessId: string,
    invoiceId: string,
    { retryFailed = true, authenticate = false }: CollectOptions = {},
  ): Promise<{ nextAction?: NextAction }> {
    const [original] = await db
      .select()
      .from(invoices)
      .where(and(eq(invoices.id, invoiceId), eq(invoices.businessId, businessId)));
    if (original?.kind === "signup") {
      if (original.status === "open") {
        if (!completeSignup)
          throw new ORPCError("CONFLICT", {
            message: "Complete the signup SetupIntent to collect this invoice",
          });
        const result = await completeSignup(businessId, original.setupIntentId);
        if (authenticate && result.nextAction?.type === "authenticate")
          return {
            nextAction: { ...result.nextAction, publishableKey: requiredEnv("STRIPE_PUBLIC_KEY") },
          };
      }
      return {};
    }
    const claim = await db.transaction(async (tx) => {
      const [invoice] = await tx
        .select()
        .from(invoices)
        .where(and(eq(invoices.id, invoiceId), eq(invoices.businessId, businessId)))
        .for("update");
      if (!invoice || invoice.itemizing)
        throw new ORPCError("NOT_FOUND", { message: "Invoice not found" });
      if (invoice.status !== "open") return null;
      const [purchase] = await tx
        .select({ periodEnd: subscriptionItems.periodEnd })
        .from(subscriptionItems)
        .where(eq(subscriptionItems.initialInvoiceId, invoiceId));
      const expiresAt = purchase?.periodEnd ?? null;
      const [latest] = await tx
        .select()
        .from(paymentAttempts)
        .where(eq(paymentAttempts.invoiceId, invoiceId))
        .orderBy(desc(paymentAttempts.sequence))
        .limit(1);
      if (latest && latest.status !== "failed") return { invoice, attempt: latest, expiresAt };
      if (latest && !retryFailed) return null;
      if (expiresAt && expiresAt.getTime() <= Date.now())
        throw new ORPCError("CONFLICT", { message: "Purchase coverage period has expired" });
      const [stored] = await tx.select().from(accounts).where(eq(accounts.businessId, businessId));
      if (!stored) throw new ORPCError("NOT_FOUND", { message: "Billing account not provisioned" });
      const account = settledAccount(stored);
      const [attempt] = await tx
        .insert(paymentAttempts)
        .values({
          invoiceId,
          sequence: (latest?.sequence ?? 0) + 1,
          amountCents: String(invoice.totalCents),
          customerId: account.gatewayCustomerId,
          paymentMethodId: account.paymentMethodId,
        })
        .returning();
      if (!attempt) throw new ORPCError("INTERNAL_SERVER_ERROR");
      return { invoice, attempt, expiresAt };
    });
    if (!claim) return {};
    const { attempt } = claim;
    let paymentIntentId = attempt.paymentIntentId;
    if (!paymentIntentId) {
      const intent = await provider().createPaymentIntent({
        invoiceId,
        attemptId: attempt.id,
        customerId: attempt.customerId,
        paymentMethodId: attempt.paymentMethodId,
        amountCents: attempt.amountCents,
      });
      await db
        .update(paymentAttempts)
        .set({ paymentIntentId: intent.id })
        .where(and(eq(paymentAttempts.id, attempt.id), isNull(paymentAttempts.paymentIntentId)));
      const [saved] = await db
        .select()
        .from(paymentAttempts)
        .where(eq(paymentAttempts.id, attempt.id));
      paymentIntentId = saved?.paymentIntentId ?? null;
      if (!paymentIntentId) throw new ORPCError("INTERNAL_SERVER_ERROR");
    }
    let intent = await provider().retrievePaymentIntent(paymentIntentId);
    const verify = () => checkIntent(intent, paymentIntentId, attempt);
    verify();
    if (intent.status === "requires_action") {
      const [account] = await db
        .select({ method: accounts.paymentMethodId })
        .from(accounts)
        .where(eq(accounts.businessId, businessId));
      if (account?.method && account.method !== attempt.paymentMethodId) {
        intent = await provider().cancelPaymentIntent(paymentIntentId, attempt.id);
        verify();
        if (intent.status !== "canceled")
          throw new ORPCError("BAD_GATEWAY", {
            message: "Previous card payment has not been canceled",
          });
      }
    }
    if (intent.status === "requires_confirmation") {
      if (claim.expiresAt && claim.expiresAt.getTime() <= Date.now())
        throw new ORPCError("CONFLICT", { message: "Purchase coverage period has expired" });
      intent = await provider().confirmPaymentIntent(paymentIntentId, attempt.id);
      verify();
    }
    const status =
      intent.status === "succeeded"
        ? "succeeded"
        : intent.status === "requires_payment_method" || intent.status === "canceled"
          ? "failed"
          : intent.status === "requires_action"
            ? "requires_action"
            : "pending";
    if (
      status === "succeeded" &&
      !new Decimal(String(intent.amount_received)).eq(attempt.amountCents)
    )
      throw new ORPCError("BAD_GATEWAY", {
        message: "Payment received amount does not match invoice",
      });
    await db.transaction(async (tx) => {
      // Lock the account before the invoice, as finalize does.
      if (status === "succeeded")
        await tx.select().from(accounts).where(eq(accounts.businessId, businessId)).for("update");
      await tx.select().from(invoices).where(eq(invoices.id, invoiceId)).for("update");
      await tx
        .update(paymentAttempts)
        .set({
          status,
          finishedAt: status === "succeeded" || status === "failed" ? new Date() : null,
        })
        .where(
          and(
            eq(paymentAttempts.id, attempt.id),
            inArray(paymentAttempts.status, ["pending", "requires_action"]),
          ),
        );
      if (status === "succeeded") {
        const paid = await tx
          .update(invoices)
          .set({ status: "paid", paidAt: new Date() })
          .where(and(eq(invoices.id, invoiceId), eq(invoices.status, "open")))
          .returning({ id: invoices.id });
        if (paid.length) {
          await tx
            .update(accounts)
            .set({ policyPublished: false })
            .where(eq(accounts.businessId, businessId));
          await grantCredit(tx, invoiceId);
        }
      }
    });
    const result = await summary(businessId, invoiceId);
    if (
      authenticate &&
      result.invoice.status === "open" &&
      result.attempts[0]?.id === attempt.id &&
      result.attempts[0].status === "requires_action"
    ) {
      if (claim.expiresAt && claim.expiresAt.getTime() <= Date.now())
        throw new ORPCError("CONFLICT", { message: "Purchase coverage period has expired" });
      if (!intent.client_secret)
        throw new ORPCError("BAD_GATEWAY", { message: "Payment authentication is unavailable" });
      const requestedAt = new Date();
      await db.transaction(async (tx) => {
        await tx
          .update(paymentAttempts)
          .set({ authenticationRequestedAt: requestedAt })
          .where(eq(paymentAttempts.id, attempt.id));
        await tx
          .update(billingCycles)
          .set({ nextAttemptAt: requestedAt })
          .where(eq(billingCycles.invoiceId, invoiceId));
      });
      return {
        nextAction: {
          type: "authenticate",
          clientSecret: intent.client_secret,
          paymentMethodId: attempt.paymentMethodId,
          publishableKey: requiredEnv("STRIPE_PUBLIC_KEY"),
        },
      };
    }
    return {};
  }

  async function collect(
    businessId: string,
    invoiceId: string,
    options?: CollectOptions,
  ): Promise<PublicApiOutputs["invoices"]["pay"]> {
    const { nextAction } = await charge(businessId, invoiceId, options);
    const detail = await get(businessId, invoiceId);
    return nextAction ? { ...detail, nextAction } : detail;
  }

  return {
    get,
    items,
    finalize,
    create,
    charge,
    collect,
    async recoverPurchases() {
      const pending = await db
        .select({ businessId: invoices.businessId, invoiceId: invoices.id })
        .from(paymentAttempts)
        .innerJoin(invoices, eq(invoices.id, paymentAttempts.invoiceId))
        .where(
          and(
            or(
              eq(paymentAttempts.status, "pending"),
              and(
                eq(paymentAttempts.status, "requires_action"),
                or(
                  gt(paymentAttempts.createdAt, new Date(Date.now() - 3_600_000)),
                  gt(paymentAttempts.authenticationRequestedAt, new Date(Date.now() - 3_600_000)),
                ),
              ),
            ),
            eq(invoices.kind, "purchase"),
            eq(invoices.status, "open"),
          ),
        )
        .orderBy(asc(paymentAttempts.createdAt));
      for (const row of pending) {
        try {
          await charge(row.businessId, row.invoiceId, { retryFailed: false });
        } catch (error) {
          logger.error(
            { err: error, invoiceId: row.invoiceId },
            "Purchase payment recovery failed",
          );
        }
      }
    },
    list: async (businessId: string, limit: number, offset: number) => {
      const rows = await db
        .select()
        .from(invoices)
        .where(and(eq(invoices.businessId, businessId), eq(invoices.itemizing, false)))
        .orderBy(desc(invoices.createdAt), desc(invoices.id))
        .limit(limit + 1)
        .offset(offset);
      return {
        items: rows.slice(0, limit).map(view),
        nextOffset: rows.length > limit ? offset + limit : null,
      };
    },
  };
}
