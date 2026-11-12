import Stripe from "stripe";
import { ORPCError } from "@orpc/server";
import { requiredEnv } from "@pbx/runtime/http";
import { Decimal } from "./decimal.ts";

export function referenceId(value: string | { id: string } | null) {
  return typeof value === "string" ? value : value?.id;
}

export function paymentGateway({
  baseUrl = requiredEnv("STRIPE_URL"),
  secretKey = requiredEnv("STRIPE_SECRET_KEY"),
  fetch = globalThis.fetch,
}: {
  baseUrl?: string;
  secretKey?: string;
  fetch?: typeof globalThis.fetch;
} = {}) {
  const url = new URL(baseUrl);
  const localHttp = url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (!localHttp && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("STRIPE_URL must be an HTTPS origin without a path or credentials");

  const stripe = new Stripe(secretKey, {
    host: url.hostname,
    port: url.port || (localHttp ? "80" : "443"),
    protocol: localHttp ? "http" : "https",
    timeout: 10_000,
    maxNetworkRetries: 1,
    httpClient: Stripe.createFetchHttpClient(fetch),
  });

  async function request<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof Stripe.errors.StripeError)
        throw new ORPCError("BAD_GATEWAY", { message: "Payment gateway request failed" });
      throw error;
    }
  }

  return {
    cancelPaymentIntent: (paymentIntentId: string, purchaseId: string) =>
      request(() =>
        stripe.paymentIntents.cancel(
          paymentIntentId,
          {},
          { idempotencyKey: `compensation:${purchaseId}:cancel` },
        ),
      ),
    createRefund: (paymentIntentId: string, purchaseId: string, amountCents: string) =>
      request(() =>
        stripe.refunds.create(
          {
            payment_intent: paymentIntentId,
            amount: new Decimal(amountCents).toNumber(),
            metadata: { purchaseId },
          },
          { idempotencyKey: `compensation:${purchaseId}:refund` },
        ),
      ),
    findRefund: (paymentIntentId: string, purchaseId: string) =>
      request(async () => {
        for await (const refund of stripe.refunds.list({
          payment_intent: paymentIntentId,
          limit: 100,
        }))
          if (refund.metadata?.purchaseId === purchaseId) return refund;
        return null;
      }),
    createPaymentIntent: (input: {
      invoiceId: string;
      attemptId: string;
      customerId: string;
      paymentMethodId: string;
      amountCents: string;
    }) =>
      request(() =>
        stripe.paymentIntents.create(
          {
            amount: new Decimal(input.amountCents).toNumber(),
            currency: "usd",
            customer: input.customerId,
            payment_method: input.paymentMethodId,
            confirm: false,
            metadata: { invoiceId: input.invoiceId, attemptId: input.attemptId },
          },
          { idempotencyKey: `payment:${input.attemptId}:create` },
        ),
      ),
    retrievePaymentIntent: (paymentIntentId: string) =>
      request(() => stripe.paymentIntents.retrieve(paymentIntentId)),
    confirmPaymentIntent: (paymentIntentId: string, attemptId: string) =>
      request(async () => {
        try {
          return await stripe.paymentIntents.confirm(
            paymentIntentId,
            { off_session: true },
            { idempotencyKey: `payment:${attemptId}:confirm` },
          );
        } catch (error) {
          if (error instanceof Stripe.errors.StripeCardError && error.payment_intent)
            return error.payment_intent;
          throw error;
        }
      }),
    createSetupIntent: (customerId: string, requestId: string) => {
      // The course gateway uses the payment_method_types parameter.
      const params: Stripe.SetupIntentCreateParams & { payment_method_types: ["card"] } = {
        customer: customerId,
        usage: "off_session",
        payment_method_types: ["card"],
      };
      return request(() =>
        stripe.setupIntents.create(params, { idempotencyKey: `card-setup:${requestId}` }),
      );
    },
    retrieveSetupIntent: (setupIntentId: string) =>
      request(() => stripe.setupIntents.retrieve(setupIntentId)),
    retrievePaymentMethod: (paymentMethodId: string) =>
      request(() => stripe.paymentMethods.retrieve(paymentMethodId)),
    createCustomer: (businessId: string) =>
      request(() =>
        stripe.customers.create(
          { metadata: { businessId } },
          { idempotencyKey: `business:${businessId}:customer` },
        ),
      ),
    retrieveCustomer: async (customerId: string) => {
      const customer = await request(() => stripe.customers.retrieve(customerId));
      if (customer.deleted)
        throw new ORPCError("BAD_GATEWAY", { message: "Payment gateway customer is deleted" });
      return customer;
    },
  };
}
