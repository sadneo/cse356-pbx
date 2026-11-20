import Stripe from "stripe";
import { isIP } from "node:net";
import { ORPCError } from "@orpc/server";
import { requiredEnv } from "@pbx/runtime/http";
import { Decimal } from "./decimal.ts";
import { z } from "zod";

export type Customer = z.output<typeof customerResult>;
export type Setup = z.output<typeof setupResult>;
export type Method = z.output<typeof methodResult>;
export type Payment = z.output<typeof signupPayment>;
export type PaymentInput = {
  id: string;
  gateway_customer_id: string;
  payment_method_id: string;
  total_cents: number;
};

export interface Gateway {
  createCustomer(businessId: string): Promise<Customer>;
  findCustomer(businessId: string): Promise<Customer | null>;
  createSetup(customerId: string): Promise<Setup>;
  getSetup(id: string): Promise<Setup>;
  getMethod(id: string): Promise<Method>;
  createPayment(invoice: PaymentInput): Promise<Payment>;
  findPayment(customerId: string, invoiceId: string): Promise<Payment | null>;
  getPayment(id: string): Promise<Payment>;
  confirmPayment(id: string, invoiceId: string): Promise<void>;
  cancelPayment(id: string): Promise<void>;
}

export class GatewayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GatewayError";
  }
}

function invalid(): never {
  throw new GatewayError("Invalid gateway response; reconciliation required");
}

const text = z.string().min(1);
const reference = z
  .union([text, z.object({ id: text })])
  .transform((value) => (typeof value === "string" ? value : value.id));
const gatewayCents = z.int().nonnegative();
const metadata = z.record(z.string(), z.string());
const pageResult = z.object({ data: z.array(z.unknown()), has_more: z.boolean() });
const paymentFields = {
  id: text,
  customer: reference,
  amount: gatewayCents,
  currency: z.literal("usd"),
  status: text,
};
const customerResult = z.object({ id: text, metadata });
const setupResult = z.object({
  id: text,
  customer: text,
  status: text,
  usage: text,
  payment_method: text.nullable(),
  client_secret: text.nullable(),
});
const methodResult = z.object({ id: text, customer: text.nullable() });
const signupPayment = z.object({
  ...paymentFields,
  customer: text,
  currency: text,
  payment_method: text.nullable(),
  metadata,
  client_secret: text.nullable(),
  last_payment_error: z
    .object({
      code: text.optional(),
      payment_method: reference.optional(),
    })
    .nullish(),
});

function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) invalid();
  return result.data;
}

const customer = (value: unknown): Customer => parse(customerResult, value);
const setup = (value: unknown): Setup => parse(setupResult, value);
const method = (value: unknown): Method => parse(methodResult, value);
const payment = (value: unknown): Payment => parse(signupPayment, value);

function cents(value: unknown): number {
  return parse(gatewayCents, value);
}

function identified<T extends { id: string }>(value: T, id: string): T {
  if (value.id !== id) invalid();
  return value;
}

async function find<T extends { id: string }>(
  list: (cursor?: string) => Promise<unknown>,
  parseItem: (value: unknown) => T,
  matches: (value: T) => boolean,
): Promise<T | null> {
  let cursor: string | undefined;
  let found: T | null = null;
  const seen = new Set<string>();
  for (;;) {
    const page = parse(pageResult, await list(cursor));
    for (const entry of page.data) {
      const value = parseItem(entry);
      if (seen.has(value.id)) invalid();
      seen.add(value.id);
      cursor = value.id;
      if (matches(value)) {
        if (found) throw new GatewayError("Multiple gateway matches; operations review required");
        found = value;
      }
    }
    if (!page.has_more) return found;
    if (!page.data.length) invalid();
  }
}

function stripeClient(apiUrl: string, secretKey: string, fetch = globalThis.fetch) {
  let url: URL;
  try {
    url = new URL(apiUrl);
    const loopback =
      url.hostname === "localhost" ||
      url.hostname === "[::1]" ||
      (isIP(url.hostname) === 4 && url.hostname.startsWith("127."));
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(apiUrl)
    )
      throw new Error();
  } catch {
    throw new GatewayError("Gateway URL must be an HTTPS origin (HTTP allowed only on loopback)");
  }
  let stripe: Stripe;
  try {
    stripe = new Stripe(secretKey, {
      host: url.hostname,
      port: url.port || (url.protocol === "https:" ? "443" : "80"),
      protocol: url.protocol === "https:" ? "https" : "http",
      timeout: 4000,
      maxNetworkRetries: 0,
      telemetry: false,
      // The Node transport retries ECONNRESET/EPIPE even with zero retries; fetch does not.
      httpClient: Stripe.createFetchHttpClient(fetch),
    });
  } catch {
    throw new GatewayError("Invalid gateway configuration");
  }

  return stripe;
}

export function createGateway(apiUrl: string, secretKey: string): Gateway {
  return signupGateway(stripeClient(apiUrl, secretKey));
}

export function billingGateways(apiUrl: string, secretKey: string) {
  const stripe = stripeClient(apiUrl, secretKey);
  return { signup: signupGateway(stripe), payments: collectionGateway(stripe) };
}

function signupGateway(stripe: Stripe): Gateway {
  let active = 0;
  const waiting: (() => void)[] = [];
  async function run<T>(operation: () => Promise<T>, post = false): Promise<T> {
    if (active >= 2) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await operation();
        } catch (error) {
          if (error instanceof GatewayError) throw error;
          const sdkError = error instanceof Stripe.errors.StripeError ? error : undefined;
          if (
            post &&
            sdkError?.statusCode === 409 &&
            sdkError.code === "idempotency_key_in_use" &&
            attempt < 3
          ) {
            await new Promise((resolve) => setTimeout(resolve, 500));
            continue;
          }
          throw new GatewayError("Gateway request failed; reconcile remote state before retrying");
        }
      }
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }

  return {
    createCustomer: (businessId) =>
      run(async () => {
        const result = customer(
          await stripe.customers.create(
            { metadata: { business_id: businessId } },
            { idempotencyKey: `customer-${businessId}` },
          ),
        );
        if (result.metadata.business_id !== businessId) invalid();
        return result;
      }, true),
    findCustomer: (businessId) =>
      run(() =>
        find(
          (starting_after) =>
            stripe.customers.list({ limit: 100, ...(starting_after ? { starting_after } : {}) }),
          customer,
          (value) => value.metadata.business_id === businessId,
        ),
      ),
    createSetup: (customerId) =>
      run(async () => {
        const result = setup(
          await stripe.setupIntents.create({
            customer: customerId,
            usage: "off_session",
            // @ts-expect-error The course gateway uses the legacy payment_method_types parameter.
            payment_method_types: ["card"],
          }),
        );
        if (result.customer !== customerId || result.usage !== "off_session") invalid();
        return result;
      }, true),
    getSetup: (id) =>
      run(async () => identified(setup(await stripe.setupIntents.retrieve(id)), id)),
    getMethod: (id) =>
      run(async () => identified(method(await stripe.paymentMethods.retrieve(id)), id)),
    createPayment: (invoice) => {
      const { id, gateway_customer_id, payment_method_id, total_cents } = invoice;
      return run(async () => {
        const result = payment(
          await stripe.paymentIntents.create(
            {
              customer: gateway_customer_id,
              payment_method: payment_method_id,
              amount: cents(total_cents),
              currency: "usd",
              capture_method: "automatic",
              confirm: false,
              // @ts-expect-error The course gateway uses the legacy payment_method_types parameter.
              payment_method_types: ["card"],
              metadata: { invoice_id: id },
            },
            { idempotencyKey: `invoice-${id}-create` },
          ),
        );
        if (
          result.customer !== gateway_customer_id ||
          result.payment_method !== payment_method_id ||
          result.amount !== total_cents ||
          result.currency !== "usd" ||
          result.metadata.invoice_id !== id
        )
          invalid();
        return result;
      }, true);
    },
    findPayment: (customerId, invoiceId) =>
      run(() =>
        find(
          (starting_after) =>
            stripe.paymentIntents.list({
              customer: customerId,
              limit: 100,
              ...(starting_after ? { starting_after } : {}),
            }),
          (value) => {
            const result = payment(value);
            if (result.customer !== customerId) invalid();
            return result;
          },
          (value) => value.metadata.invoice_id === invoiceId,
        ),
      ),
    getPayment: (id) =>
      run(async () => identified(payment(await stripe.paymentIntents.retrieve(id)), id)),
    confirmPayment: (id, invoiceId) =>
      run(async () => {
        await stripe.paymentIntents.confirm(
          id,
          { off_session: true },
          { idempotencyKey: `invoice-${invoiceId}-confirm` },
        );
      }, true),
    cancelPayment: (id) =>
      run(async () => {
        await stripe.paymentIntents.cancel(id);
      }, true),
  };
}

const collectedPayment = z.object({
  ...paymentFields,
  amount_received: gatewayCents,
  client_secret: z.string().min(1).nullable().optional(),
});
const refundResult = z.object({
  id: text,
  payment_intent: reference,
  amount: gatewayCents,
  currency: z.literal("usd"),
  status: text,
  metadata,
});

export function matchesPayment(
  intent: { id: string; customer: string; amount: number },
  expected: { id: string | null; customer: string; amount: string },
) {
  return (
    intent.id === expected.id &&
    intent.customer === expected.customer &&
    new Decimal(String(intent.amount)).eq(expected.amount)
  );
}

export function checkIntent(
  intent: { id: string; customer: string; amount: number },
  intentId: string | null,
  attempt: { customerId: string; amountCents: string },
) {
  if (
    !matchesPayment(intent, {
      id: intentId,
      customer: attempt.customerId,
      amount: attempt.amountCents,
    })
  )
    throw new ORPCError("BAD_GATEWAY", { message: "Payment result does not match invoice" });
}

export function paymentGateway({
  baseUrl = requiredEnv("STRIPE_API_URL"),
  secretKey = requiredEnv("STRIPE_SECRET_KEY"),
  fetch = globalThis.fetch,
}: { baseUrl?: string; secretKey?: string; fetch?: typeof globalThis.fetch } = {}) {
  return collectionGateway(stripeClient(baseUrl, secretKey, fetch));
}

export type PaymentGateway = ReturnType<typeof paymentGateway>;

function collectionGateway(stripe: Stripe) {
  async function request<T>(work: () => Promise<T>) {
    try {
      return await work();
    } catch (error) {
      if (
        error instanceof Stripe.errors.StripeError ||
        error instanceof z.ZodError ||
        error instanceof GatewayError
      )
        throw new ORPCError("BAD_GATEWAY", {
          message: "Payment gateway request failed",
          cause: error,
        });
      throw error;
    }
  }
  return {
    createPaymentIntent: (input: {
      invoiceId: string;
      attemptId: string;
      customerId: string;
      paymentMethodId: string;
      amountCents: string;
    }) =>
      request(async () =>
        collectedPayment.parse(
          await stripe.paymentIntents.create(
            {
              amount: new Decimal(input.amountCents).toNumber(),
              currency: "usd",
              customer: input.customerId,
              payment_method: input.paymentMethodId,
              confirm: false,
              metadata: { invoice_id: input.invoiceId, attempt_id: input.attemptId },
            },
            { idempotencyKey: `payment:${input.attemptId}:create` },
          ),
        ),
      ),
    retrievePaymentIntent: (id: string) =>
      request(async () => collectedPayment.parse(await stripe.paymentIntents.retrieve(id))),
    confirmPaymentIntent: (id: string, attemptId: string) =>
      request(async () => {
        try {
          return collectedPayment.parse(
            await stripe.paymentIntents.confirm(
              id,
              { off_session: true },
              { idempotencyKey: `payment:${attemptId}:confirm` },
            ),
          );
        } catch (error) {
          if (error instanceof Stripe.errors.StripeCardError && error.payment_intent)
            return collectedPayment.parse(error.payment_intent);
          throw error;
        }
      }),
    cancelPaymentIntent: (id: string, operationId: string) =>
      request(async () =>
        collectedPayment.parse(
          await stripe.paymentIntents.cancel(
            id,
            {},
            { idempotencyKey: `compensation:${operationId}:cancel` },
          ),
        ),
      ),
    createRefund: (id: string, purchaseId: string, amountCents: string) =>
      request(async () =>
        refundResult.parse(
          await stripe.refunds.create(
            {
              payment_intent: id,
              amount: new Decimal(amountCents).toNumber(),
              metadata: { purchaseId },
            },
            { idempotencyKey: `compensation:${purchaseId}:refund` },
          ),
        ),
      ),
    findRefund: (id: string, purchaseId: string) =>
      request(() =>
        find(
          (cursor) =>
            stripe.refunds.list({
              payment_intent: id,
              limit: 100,
              ...(cursor ? { starting_after: cursor } : {}),
            }),
          (value) => refundResult.parse(value),
          (value) => value.metadata.purchaseId === purchaseId,
        ),
      ),
  };
}
