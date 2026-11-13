import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import type { database } from "@pbx/runtime/database";
import { Decimal } from "./decimal.ts";
import { paymentGateway } from "./gateway.ts";
import { chargeableNow } from "./period.ts";
import {
  accounts,
  compensations,
  invoiceLines,
  invoices,
  paymentAttempts,
  subscriptionItems,
} from "./schema.ts";

type Database = Awaited<ReturnType<typeof database>>["db"];
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
const retentionMs = 23 * 60 * 60 * 1000;

async function chain(tx: Transaction, businessId: string, invoiceId: string) {
  const rows: (typeof invoices.$inferSelect)[] = [];
  let next: string | null = invoiceId;
  while (next) {
    if (rows.some((row) => row.id === next)) throw new ORPCError("INTERNAL_SERVER_ERROR");
    const [row] = await tx
      .select()
      .from(invoices)
      .where(and(eq(invoices.id, next), eq(invoices.businessId, businessId)))
      .for("update");
    if (!row) throw new ORPCError("INTERNAL_SERVER_ERROR");
    rows.push(row);
    next = row.carriedToInvoiceId;
  }
  return rows;
}

export function compensationService(db: Database) {
  let gateway: ReturnType<typeof paymentGateway> | undefined;
  const provider = () => (gateway ??= paymentGateway());

  return async function compensate(businessId: string, purchaseId: string) {
    await db.transaction(async (tx) => {
      const [account] = await tx
        .select()
        .from(accounts)
        .where(eq(accounts.businessId, businessId))
        .for("update");
      if (!account)
        throw new ORPCError("NOT_FOUND", { message: "Billing account not provisioned" });
      const [existing] = await tx
        .select()
        .from(compensations)
        .where(eq(compensations.purchaseId, purchaseId));
      if (existing) {
        if (existing.businessId !== businessId) throw new ORPCError("NOT_FOUND");
        return;
      }
      const [purchase] = await tx
        .select()
        .from(subscriptionItems)
        .where(eq(subscriptionItems.id, purchaseId));
      if (
        purchase &&
        (purchase.businessId !== businessId ||
          !["local_number", "toll_free_number"].includes(purchase.product))
      )
        throw new ORPCError("CONFLICT", { message: "Only a number purchase can be compensated" });
      if (!purchase) {
        await tx
          .insert(compensations)
          .values({ businessId, purchaseId, status: "completed", completedAt: new Date() });
        return;
      }
      const [line] = await tx
        .select()
        .from(invoiceLines)
        .where(
          and(
            eq(invoiceLines.invoiceId, purchase.initialInvoiceId),
            eq(invoiceLines.sourceRef, purchaseId),
          ),
        );
      if (!line || !new Decimal(line.amountCents).round(0, Decimal.roundDown).eq(line.amountCents))
        throw new ORPCError("INTERNAL_SERVER_ERROR");
      const path = await chain(tx, businessId, purchase.initialInvoiceId);
      const target = path.at(-1)!;
      await tx
        .update(accounts)
        .set({ policyPublished: false })
        .where(eq(accounts.businessId, businessId));
      await tx.insert(compensations).values({
        businessId,
        purchaseId,
        invoiceId: purchase.initialInvoiceId,
        amountCents: line.amountCents,
        refundRequestedAt: new Date(),
      });
      await tx.update(invoices).set({ collectionBlocked: true }).where(eq(invoices.id, target.id));
      await tx
        .update(subscriptionItems)
        .set({ renew: false, retiredAt: new Date() })
        .where(eq(subscriptionItems.id, purchaseId));
    });

    return db.transaction(async (tx) => {
      await tx.select().from(accounts).where(eq(accounts.businessId, businessId)).for("update");
      const [note] = await tx
        .select()
        .from(compensations)
        .where(eq(compensations.purchaseId, purchaseId))
        .for("update");
      if (!note || note.businessId !== businessId) throw new ORPCError("NOT_FOUND");
      if (note.status !== "pending" || !note.invoiceId) return { status: note.status };
      await tx
        .update(accounts)
        .set({ policyPublished: false })
        .where(eq(accounts.businessId, businessId));
      const path = await chain(tx, businessId, note.invoiceId);
      const target = path.at(-1)!;
      const [attempt] = await tx
        .select()
        .from(paymentAttempts)
        .where(eq(paymentAttempts.invoiceId, target.id))
        .orderBy(desc(paymentAttempts.sequence))
        .limit(1);
      let paid = target.status === "paid";
      if (attempt && attempt.status !== "failed") {
        let intentId = attempt.paymentIntentId;
        if (!intentId) {
          if (Date.now() - attempt.createdAt.getTime() >= retentionMs) {
            await tx
              .update(compensations)
              .set({ status: "needs_review" })
              .where(eq(compensations.purchaseId, purchaseId));
            return { status: "needs_review" as const };
          }
          const created = await provider().createPaymentIntent({
            invoiceId: target.id,
            attemptId: attempt.id,
            customerId: attempt.customerId,
            paymentMethodId: attempt.paymentMethodId,
            amountCents: attempt.amountCents,
          });
          intentId = created.id;
          await tx
            .update(paymentAttempts)
            .set({ paymentIntentId: intentId })
            .where(eq(paymentAttempts.id, attempt.id));
        }
        let intent = await provider().retrievePaymentIntent(intentId);
        const verify = () => {
          if (
            intent.id !== intentId ||
            intent.customer !== attempt.customerId ||
            !new Decimal(String(intent.amount)).eq(attempt.amountCents)
          )
            throw new ORPCError("BAD_GATEWAY", {
              message: "Compensation payment does not match invoice",
            });
        };
        verify();
        if (
          [
            "requires_confirmation",
            "requires_action",
            "requires_payment_method",
            "requires_capture",
          ].includes(intent.status)
        ) {
          intent = await provider().cancelPaymentIntent(intentId, purchaseId);
          verify();
        }
        if (intent.status !== "succeeded" && intent.status !== "canceled")
          return { status: "pending" as const };
        paid = intent.status === "succeeded";
        if (paid && !new Decimal(String(intent.amount_received)).eq(attempt.amountCents))
          throw new ORPCError("BAD_GATEWAY");
        await tx
          .update(paymentAttempts)
          .set({ status: paid ? "succeeded" : "failed", finishedAt: new Date() })
          .where(eq(paymentAttempts.id, attempt.id));
        if (paid)
          await tx
            .update(invoices)
            .set({ status: "paid", paidAt: target.paidAt ?? new Date() })
            .where(eq(invoices.id, target.id));
        if (paid && new Decimal(note.amountCents).gt("0")) {
          let refund = await provider().findRefund(intentId, purchaseId);
          if (!refund) {
            if (Date.now() - note.refundRequestedAt!.getTime() >= retentionMs) {
              await tx
                .update(compensations)
                .set({ status: "needs_review" })
                .where(eq(compensations.purchaseId, purchaseId));
              return { status: "needs_review" as const };
            }
            refund = await provider().createRefund(intentId, purchaseId, note.amountCents);
          }
          if (
            refund.payment_intent !== intentId ||
            !new Decimal(String(refund.amount)).eq(note.amountCents) ||
            refund.metadata.purchaseId !== purchaseId
          )
            throw new ORPCError("BAD_GATEWAY", { message: "Refund does not match purchase" });
          await tx
            .update(compensations)
            .set({ refundId: refund.id })
            .where(eq(compensations.purchaseId, purchaseId));
          if (refund.status !== "succeeded") {
            const status =
              refund.status === "failed" || refund.status === "canceled"
                ? ("needs_review" as const)
                : ("pending" as const);
            await tx
              .update(compensations)
              .set({ status })
              .where(eq(compensations.purchaseId, purchaseId));
            return { status };
          }
        }
      } else if (paid && new Decimal(note.amountCents).gt("0")) {
        await tx
          .update(compensations)
          .set({ status: "needs_review" })
          .where(eq(compensations.purchaseId, purchaseId));
        return { status: "needs_review" as const };
      }
      for (const row of path) {
        const credit = new Decimal(row.creditedAmountCents).plus(note.amountCents);
        if (credit.gt(row.exactAmountCents)) throw new ORPCError("INTERNAL_SERVER_ERROR");
        const remaining = new Decimal(row.exactAmountCents).minus(credit);
        await tx
          .update(invoices)
          .set({
            creditedAmountCents: credit.toString(),
            ...(row.id === target.id && !paid
              ? {
                  status: remaining.eq("0")
                    ? ("credited" as const)
                    : chargeableNow(remaining.round(0, Decimal.roundDown).toString())
                      ? ("open" as const)
                      : ("deferred" as const),
                }
              : {}),
          })
          .where(eq(invoices.id, row.id));
      }
      await tx
        .update(compensations)
        .set({ status: "completed", completedAt: new Date() })
        .where(eq(compensations.purchaseId, purchaseId));
      const others = await tx
        .select()
        .from(compensations)
        .where(
          and(
            eq(compensations.businessId, businessId),
            inArray(compensations.status, ["pending", "needs_review"]),
          ),
        )
        .orderBy(asc(compensations.createdAt));
      let blocked = false;
      for (const other of others) {
        if (
          other.invoiceId &&
          (await chain(tx, businessId, other.invoiceId)).at(-1)!.id === target.id
        )
          blocked = true;
      }
      await tx
        .update(invoices)
        .set({ collectionBlocked: blocked })
        .where(eq(invoices.id, target.id));
      return { status: "completed" as const };
    });
  };
}
