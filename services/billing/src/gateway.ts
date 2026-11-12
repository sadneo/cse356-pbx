import Stripe from "stripe";
import { ORPCError } from "@orpc/server";
import { requiredEnv } from "@pbx/runtime/http";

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
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("STRIPE_URL must be an HTTPS origin without a path or credentials");

  const stripe = new Stripe(secretKey, {
    host: url.hostname,
    port: url.port || "443",
    protocol: "https",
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
