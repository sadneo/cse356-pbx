import Stripe from "stripe";
import { isIP } from "node:net";
import { ORPCError } from "@orpc/server";
import { requiredEnv } from "@pbx/runtime/http";
import { Decimal } from "./decimal.ts";
import { z } from "zod";

export type Customer = { id: string; metadata: Record<string, string> };
export type Setup = {
  id: string;
  customer: string;
  status: string;
  usage: string;
  payment_method: string | null;
  client_secret: string | null;
};
export type Method = { id: string; customer: string | null; fingerprint: string | null };
export type Payment = {
  id: string;
  customer: string;
  amount: number;
  currency: string;
  payment_method: string | null;
  metadata: Record<string, string>;
  status: string;
  client_secret: string | null;
  last_payment_error?: { code?: string; payment_method?: string } | null;
};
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
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "GatewayError";
    this.retryable = retryable;
  }
}

function invalid(): never {
  throw new GatewayError("Invalid gateway response; reconciliation required", true);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== "string" || !value) invalid();
  return value;
}

function nullableText(value: unknown): string | null {
  return value === null ? null : text(value);
}

function metadata(value: unknown): Record<string, string> {
  const data = object(value);
  if (!Object.values(data).every((entry) => typeof entry === "string")) invalid();
  return { ...data } as Record<string, string>;
}

function customer(value: unknown): Customer {
  const data = object(value);
  return { id: text(data.id), metadata: metadata(data.metadata) };
}

function setup(value: unknown): Setup {
  const data = object(value);
  return {
    id: text(data.id),
    customer: text(data.customer),
    status: text(data.status),
    usage: text(data.usage),
    payment_method: nullableText(data.payment_method),
    client_secret: nullableText(data.client_secret),
  };
}

function method(value: unknown): Method {
  const data = object(value);
  const card = data.card === undefined || data.card === null ? {} : object(data.card);
  return {
    id: text(data.id),
    customer: nullableText(data.customer),
    fingerprint: card.fingerprint === undefined ? null : nullableText(card.fingerprint),
  };
}

function cents(value: unknown): number {
  // oxlint-disable-next-line no-restricted-globals -- The SDK uses native integers, never decimal conversions.
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid();
  return value;
}

function payment(value: unknown): Payment {
  const data = object(value);
  const result: Payment = {
    id: text(data.id),
    customer: text(data.customer),
    amount: cents(data.amount),
    currency: text(data.currency),
    payment_method: nullableText(data.payment_method),
    metadata: metadata(data.metadata),
    status: text(data.status),
    client_secret: nullableText(data.client_secret),
  };
  if (data.last_payment_error === null) result.last_payment_error = null;
  else if (data.last_payment_error !== undefined) {
    const error = object(data.last_payment_error);
    result.last_payment_error = error.code === undefined ? {} : { code: text(error.code) };
    if (error.payment_method !== undefined) {
      result.last_payment_error.payment_method =
        typeof error.payment_method === "string"
          ? text(error.payment_method)
          : text(object(error.payment_method).id);
    }
  }
  return result;
}

function identified<T extends { id: string }>(value: T, id: string): T {
  if (value.id !== id) invalid();
  return value;
}

async function find<T extends { id: string }>(
  list: (cursor?: string) => Promise<unknown>,
  parse: (value: unknown) => T,
  matches: (value: T) => boolean,
): Promise<T | null> {
  let cursor: string | undefined;
  let found: T | null = null;
  const seen = new Set<string>();
  for (;;) {
    const page = object(await list(cursor));
    if (!Array.isArray(page.data) || typeof page.has_more !== "boolean") invalid();
    for (const entry of page.data) {
      const value = parse(entry);
      if (seen.has(value.id)) invalid();
      seen.add(value.id);
      cursor = value.id;
      if (matches(value)) {
        if (found)
          throw new GatewayError("Multiple gateway matches; operations review required", false);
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
    throw new GatewayError(
      "Gateway URL must be an HTTPS origin (HTTP allowed only on loopback)",
      false,
    );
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
    throw new GatewayError("Invalid gateway configuration", false);
  }

  return stripe;
}

export function createGateway(apiUrl: string, secretKey: string): Gateway {
  const stripe = stripeClient(apiUrl, secretKey);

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
          const status = sdkError?.statusCode;
          throw new GatewayError(
            "Gateway request failed; reconcile remote state before retrying",
            !status || status === 409 || status === 429 || status >= 500,
          );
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

const reference = z
  .union([z.string().min(1), z.object({ id: z.string().min(1) })])
  .transform((value) => (typeof value === "string" ? value : value.id));
const gatewayCents = z.int().nonnegative();
const collectedPayment = z.object({
  id: z.string().min(1),
  customer: reference,
  amount: gatewayCents,
  amount_received: gatewayCents,
  currency: z.literal("usd"),
  status: z.string().min(1),
});
const refundResult = z.object({
  id: z.string().min(1),
  payment_intent: reference,
  amount: gatewayCents,
  currency: z.literal("usd"),
  status: z.string().min(1),
  metadata: z.record(z.string(), z.string()),
});

/** Rejects a PaymentIntent that is not the one this payment attempt created. */
export function checkIntent(
  intent: { id: string; customer: string; amount: number },
  intentId: string | null,
  attempt: { customerId: string; amountCents: string },
) {
  if (
    intent.id !== intentId ||
    intent.customer !== attempt.customerId ||
    !new Decimal(String(intent.amount)).eq(attempt.amountCents)
  )
    throw new ORPCError("BAD_GATEWAY", { message: "Payment result does not match invoice" });
}

export function paymentGateway({
  baseUrl = requiredEnv("STRIPE_API_URL"),
  secretKey = requiredEnv("STRIPE_SECRET_KEY"),
  fetch = globalThis.fetch,
}: { baseUrl?: string; secretKey?: string; fetch?: typeof globalThis.fetch } = {}) {
  const stripe = stripeClient(baseUrl, secretKey, fetch);
  async function request<T>(work: () => Promise<T>) {
    try {
      return await work();
    } catch (error) {
      if (
        error instanceof Stripe.errors.StripeError ||
        error instanceof z.ZodError ||
        error instanceof GatewayError
      )
        throw new ORPCError("BAD_GATEWAY", { message: "Payment gateway request failed" });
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
