import { and, eq, isNull, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import type { database } from "@pbx/runtime/database";
import { paymentGateway, referenceId } from "./gateway.ts";
import { accounts, billingCycles, cardSetups } from "./schema.ts";

type Database = Awaited<ReturnType<typeof database>>["db"];

export function cardService(db: Database, saved?: (businessId: string) => Promise<void>) {
  let gateway: ReturnType<typeof paymentGateway> | undefined;
  const provider = () => (gateway ??= paymentGateway());

  async function account(businessId: string) {
    const [row] = await db.select().from(accounts).where(eq(accounts.businessId, businessId));
    if (!row) throw new ORPCError("NOT_FOUND", { message: "Billing account not provisioned" });
    return row;
  }

  async function customer(businessId: string) {
    const row = await account(businessId);
    if (row.stripeCustomerId) return row.stripeCustomerId;
    const created = await provider().createCustomer(businessId);
    await db
      .update(accounts)
      .set({ stripeCustomerId: created.id })
      .where(and(eq(accounts.businessId, businessId), isNull(accounts.stripeCustomerId)));
    const saved = await account(businessId);
    if (!saved.stripeCustomerId) throw new ORPCError("INTERNAL_SERVER_ERROR");
    return saved.stripeCustomerId;
  }

  async function card(paymentMethodId: string, customerId: string) {
    const method = await provider().retrievePaymentMethod(paymentMethodId);
    const owner = referenceId(method.customer);
    if (owner !== customerId || method.type !== "card" || !method.card)
      throw new ORPCError("BAD_REQUEST", { message: "Payment method is not this customer's card" });
    return {
      paymentMethodId: method.id,
      brand: method.card.brand,
      last4: method.card.last4,
      expMonth: method.card.exp_month,
      expYear: method.card.exp_year,
    };
  }

  async function get(businessId: string) {
    const row = await account(businessId);
    if (!row.defaultPaymentMethodId) return { card: null };
    if (!row.stripeCustomerId) throw new ORPCError("INTERNAL_SERVER_ERROR");
    return { card: await card(row.defaultPaymentMethodId, row.stripeCustomerId) };
  }

  return {
    get,
    setup: async (businessId: string, requestId: string) => {
      const customerId = await customer(businessId);
      await db.insert(cardSetups).values({ requestId, businessId }).onConflictDoNothing();
      const [setup] = await db
        .select()
        .from(cardSetups)
        .where(and(eq(cardSetups.requestId, requestId), eq(cardSetups.businessId, businessId)));
      if (!setup)
        throw new ORPCError("CONFLICT", { message: "Card setup request ID is already in use" });
      const intent = setup.setupIntentId
        ? await provider().retrieveSetupIntent(setup.setupIntentId)
        : await provider().createSetupIntent(customerId, requestId);
      const owner = referenceId(intent.customer);
      if (owner !== customerId || !intent.client_secret)
        throw new ORPCError("BAD_GATEWAY", { message: "Invalid card setup response" });
      await db
        .update(cardSetups)
        .set({ setupIntentId: intent.id })
        .where(and(eq(cardSetups.requestId, requestId), isNull(cardSetups.setupIntentId)));
      return { setupIntentId: intent.id, clientSecret: intent.client_secret };
    },
    save: async (businessId: string, setupIntentId: string) => {
      const row = await account(businessId);
      const [setup] = await db
        .select()
        .from(cardSetups)
        .where(
          and(eq(cardSetups.businessId, businessId), eq(cardSetups.setupIntentId, setupIntentId)),
        );
      if (!setup) throw new ORPCError("NOT_FOUND", { message: "Card setup not found" });
      if (setup.completedAt) return get(businessId);
      const intent = await provider().retrieveSetupIntent(setupIntentId);
      const owner = referenceId(intent.customer);
      if (intent.status !== "succeeded" || owner !== row.stripeCustomerId || !intent.payment_method)
        throw new ORPCError("BAD_REQUEST", {
          message: "Card setup has not succeeded for this customer",
        });
      const methodId = referenceId(intent.payment_method);
      if (!methodId)
        throw new ORPCError("BAD_GATEWAY", { message: "Missing saved payment method" });
      if (!row.stripeCustomerId) throw new ORPCError("INTERNAL_SERVER_ERROR");
      await card(methodId, row.stripeCustomerId);
      await db.transaction(async (tx) => {
        const completed = await tx
          .update(cardSetups)
          .set({ completedAt: new Date() })
          .where(and(eq(cardSetups.requestId, setup.requestId), isNull(cardSetups.completedAt)))
          .returning({ requestId: cardSetups.requestId });
        if (!completed.length) return;
        await tx
          .update(accounts)
          .set({ defaultPaymentMethodId: methodId, revision: sql`${accounts.revision} + 1` })
          .where(eq(accounts.businessId, businessId));
        await tx
          .update(billingCycles)
          .set({ nextAttemptAt: new Date() })
          .where(eq(billingCycles.businessId, businessId));
      });
      await saved?.(businessId);
      return get(businessId);
    },
  };
}
