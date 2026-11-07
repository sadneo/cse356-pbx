import { and, eq, getDatabase, invoices, or, paymentMethods, tenants } from "@pbx/db";
import { StripeRequestError } from "@/lib/stripe/client";
import { getStripeClient } from "@/lib/stripe/config";
import { z } from "zod";
import { ServiceError, badRequest, notFound } from "../errors";
import { iso } from "../serialize";

export const attachCardSchema = z.object({
  setupIntentId: z.string().trim().min(1).max(255),
});

interface StripeCustomer {
  id: string;
}

interface StripeSetupIntent {
  id: string;
  client_secret: string | null;
  status: string;
  customer: string | { id: string } | null;
  payment_method: string | { id: string } | null;
}

interface StripePaymentMethod {
  id: string;
  card?: { brand?: string; last4?: string };
}

interface StripePaymentIntent {
  id: string;
  status: string;
}

function stripeId(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null;
  return typeof value === "string" ? value : value.id;
}

function fromStripe(error: unknown): ServiceError {
  if (error instanceof StripeRequestError) {
    if (error.status === 402 || error.code === "card_declined") {
      return new ServiceError(402, error.message, { card: "Declined" });
    }
    if (error.status >= 400 && error.status < 500) return badRequest(error.message);
    return new ServiceError(502, "The payment gateway could not complete that request.");
  }
  return new ServiceError(502, "The payment gateway could not complete that request.");
}

function requireStripe() {
  const stripe = getStripeClient();
  if (!stripe) throw badRequest("The payment gateway is not configured on this server.");
  return stripe;
}

async function loadTenant(tenantId: string) {
  const [tenant] = await getDatabase()
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  if (!tenant) throw notFound("Unknown account");
  return tenant;
}

export function presentPaymentMethod(row: typeof paymentMethods.$inferSelect) {
  return {
    id: row.id,
    brand: row.brand,
    last4: row.last4,
    isDefault: row.isDefault,
    createdAt: iso(row.createdAt),
  };
}

export async function listPaymentMethods(tenantId: string) {
  const rows = await getDatabase()
    .select()
    .from(paymentMethods)
    .where(eq(paymentMethods.tenantId, tenantId));
  return rows.map(presentPaymentMethod);
}

/**
 * Creates a Stripe Customer for the account if the gateway is configured. Local demo skips this.
 */
export async function ensureStripeCustomer(
  tenantId: string,
  email: string,
  name: string,
): Promise<string | null> {
  if (!getStripeClient()) return null;
  const tenant = await loadTenant(tenantId);
  if (tenant.stripeCustomerId) return tenant.stripeCustomerId;

  const stripe = requireStripe();
  try {
    const customer = await stripe.request<StripeCustomer>(
      "POST",
      "/customers",
      { email, name, metadata: { tenantId } },
      `customer:${tenantId}`,
    );
    await getDatabase()
      .update(tenants)
      .set({ stripeCustomerId: customer.id, updatedAt: new Date() })
      .where(eq(tenants.id, tenantId));
    return customer.id;
  } catch (error) {
    throw fromStripe(error);
  }
}

export async function createSetupIntent(tenantId: string) {
  const stripe = requireStripe();
  let tenant = await loadTenant(tenantId);
  if (!tenant.stripeCustomerId) {
    await ensureStripeCustomer(tenantId, `billing@${tenant.sipDomain}`, tenant.name);
    tenant = await loadTenant(tenantId);
  }
  if (!tenant.stripeCustomerId) {
    throw badRequest("This account has no payment customer yet.");
  }
  try {
    const intent = await stripe.request<StripeSetupIntent>("POST", "/setup_intents", {
      customer: tenant.stripeCustomerId,
      usage: "off_session",
      payment_method_types: ["card"],
    });
    if (!intent.client_secret) {
      throw new ServiceError(
        502,
        "The payment gateway did not return a SetupIntent client_secret.",
      );
    }
    return { setupIntentId: intent.id, setupIntentClientSecret: intent.client_secret };
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw fromStripe(error);
  }
}

async function setDefaultPaymentMethod(
  tenantId: string,
  paymentMethodRowId: string,
  stripePmId: string,
) {
  const db = getDatabase();
  const tenant = await loadTenant(tenantId);
  await db
    .update(paymentMethods)
    .set({ isDefault: false })
    .where(eq(paymentMethods.tenantId, tenantId));
  await db
    .update(paymentMethods)
    .set({ isDefault: true })
    .where(eq(paymentMethods.id, paymentMethodRowId));
  if (tenant.stripeCustomerId) {
    const stripe = requireStripe();
    await stripe.request("POST", `/customers/${tenant.stripeCustomerId}`, {
      invoice_settings: { default_payment_method: stripePmId },
    });
  }
}

/**
 * After Stripe.js confirmCardSetup, record the PaymentMethod (brand/last4 only) and charge
 * overdue invoices so a past_due account unblocks.
 */
export async function savePaymentMethod(tenantId: string, setupIntentId: string) {
  const stripe = requireStripe();
  const tenant = await loadTenant(tenantId);
  if (!tenant.stripeCustomerId) throw badRequest("This account has no payment customer yet.");

  let intent: StripeSetupIntent;
  try {
    intent = await stripe.request<StripeSetupIntent>("GET", `/setup_intents/${setupIntentId}`);
  } catch (error) {
    throw fromStripe(error);
  }

  if (stripeId(intent.customer) !== tenant.stripeCustomerId) {
    throw notFound("Unknown SetupIntent");
  }
  if (intent.status !== "succeeded") {
    throw badRequest(
      "Confirm the SetupIntent with Stripe.js first. The card number must not be sent here.",
    );
  }
  const stripePmId = stripeId(intent.payment_method);
  if (!stripePmId) throw badRequest("The SetupIntent has no payment method.");

  let pm: StripePaymentMethod;
  try {
    pm = await stripe.request<StripePaymentMethod>("GET", `/payment_methods/${stripePmId}`);
  } catch (error) {
    throw fromStripe(error);
  }

  const db = getDatabase();
  const [existing] = await db
    .select()
    .from(paymentMethods)
    .where(eq(paymentMethods.stripePaymentMethodId, stripePmId))
    .limit(1);
  if (existing) {
    if (existing.tenantId !== tenantId) throw notFound("Unknown SetupIntent");
    await chargeOverdueInvoices(tenantId);
    return presentPaymentMethod(existing);
  }

  const [others] = await db
    .select({ id: paymentMethods.id })
    .from(paymentMethods)
    .where(eq(paymentMethods.tenantId, tenantId))
    .limit(1);

  const [row] = await db
    .insert(paymentMethods)
    .values({
      tenantId,
      stripePaymentMethodId: stripePmId,
      brand: pm.card?.brand ?? "unknown",
      last4: pm.card?.last4 ?? "",
      isDefault: !others,
    })
    .returning();
  if (!row) throw new Error("Payment method insert returned no row");
  if (row.isDefault) {
    try {
      await setDefaultPaymentMethod(tenantId, row.id, stripePmId);
    } catch (error) {
      throw fromStripe(error);
    }
  }

  await chargeOverdueInvoices(tenantId);
  return presentPaymentMethod(row);
}

export async function deletePaymentMethod(tenantId: string, id: string): Promise<void> {
  const db = getDatabase();
  const [row] = await db
    .select()
    .from(paymentMethods)
    .where(and(eq(paymentMethods.id, id), eq(paymentMethods.tenantId, tenantId)))
    .limit(1);
  if (!row) throw notFound("Unknown card");

  const stripe = getStripeClient();
  if (stripe) {
    try {
      await stripe.request("POST", `/payment_methods/${row.stripePaymentMethodId}/detach`);
    } catch (error) {
      if (!(error instanceof StripeRequestError) || error.status !== 404) throw fromStripe(error);
    }
  }

  await db.delete(paymentMethods).where(eq(paymentMethods.id, row.id));
  if (row.isDefault) {
    const [next] = await db
      .select()
      .from(paymentMethods)
      .where(eq(paymentMethods.tenantId, tenantId))
      .limit(1);
    if (next) {
      try {
        await setDefaultPaymentMethod(tenantId, next.id, next.stripePaymentMethodId);
      } catch (error) {
        throw fromStripe(error);
      }
    }
  }
}

async function defaultStripePaymentMethodId(tenantId: string): Promise<string | null> {
  const [row] = await getDatabase()
    .select()
    .from(paymentMethods)
    .where(and(eq(paymentMethods.tenantId, tenantId), eq(paymentMethods.isDefault, true)))
    .limit(1);
  if (row) return row.stripePaymentMethodId;
  const [any] = await getDatabase()
    .select()
    .from(paymentMethods)
    .where(eq(paymentMethods.tenantId, tenantId))
    .limit(1);
  return any?.stripePaymentMethodId ?? null;
}

export async function payInvoice(tenantId: string, invoiceId: string) {
  const db = getDatabase();
  const [invoice] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, invoiceId), eq(invoices.tenantId, tenantId)))
    .limit(1);
  if (!invoice) throw notFound("Unknown invoice");
  if (invoice.status === "paid" || invoice.status === "void") return listOne(invoice);

  if (invoice.totalCents <= 0 || !getStripeClient()) {
    // Local demo has no payment gateway: record the invoice as paid so outbound stays open.
    const [paid] = await db
      .update(invoices)
      .set({ status: "paid", paidAt: new Date() })
      .where(eq(invoices.id, invoice.id))
      .returning();
    await maybeUnblock(tenantId);
    return listOne(paid ?? invoice);
  }

  const tenant = await loadTenant(tenantId);
  if (!tenant.stripeCustomerId) throw badRequest("This account has no card on file.");
  const paymentMethod = await defaultStripePaymentMethodId(tenantId);
  if (!paymentMethod) throw badRequest("This account has no card on file.");

  const stripe = requireStripe();
  const attempt = invoice.attemptCount + 1;
  try {
    const intent = await stripe.request<StripePaymentIntent>(
      "POST",
      "/payment_intents",
      {
        amount: invoice.totalCents,
        currency: "usd",
        customer: tenant.stripeCustomerId,
        payment_method: paymentMethod,
        off_session: true,
        confirm: true,
        metadata: { tenantId, invoiceId: invoice.id },
      },
      `invoice:${invoice.id}:attempt:${attempt}`,
    );
    if (intent.status !== "succeeded") {
      throw new ServiceError(402, `Payment is ${intent.status}.`, { card: "Not charged" });
    }
    const [paid] = await db
      .update(invoices)
      .set({
        status: "paid",
        paidAt: new Date(),
        attemptCount: attempt,
        stripePaymentIntentId: intent.id,
      })
      .where(eq(invoices.id, invoice.id))
      .returning();
    await maybeUnblock(tenantId);
    return listOne(paid ?? invoice);
  } catch (error) {
    await db.update(invoices).set({ attemptCount: attempt }).where(eq(invoices.id, invoice.id));
    if (error instanceof ServiceError) throw error;
    throw fromStripe(error);
  }
}

function listOne(row: typeof invoices.$inferSelect) {
  return {
    id: row.id,
    status: row.status,
    subtotalCents: row.subtotalCents,
    totalCents: row.totalCents,
    dueAt: iso(row.dueAt),
    paidAt: iso(row.paidAt),
    createdAt: iso(row.createdAt),
  };
}

async function maybeUnblock(tenantId: string) {
  const unpaid = await getDatabase()
    .select({ id: invoices.id })
    .from(invoices)
    .where(
      and(
        eq(invoices.tenantId, tenantId),
        or(eq(invoices.status, "open"), eq(invoices.status, "past_due")),
      ),
    )
    .limit(1);
  if (unpaid.length > 0) return;
  await getDatabase()
    .update(tenants)
    .set({ status: "active", updatedAt: new Date() })
    .where(eq(tenants.id, tenantId));
}

/** Spec: when a new card is added, charge overdue invoices immediately. */
export async function chargeOverdueInvoices(tenantId: string): Promise<void> {
  const rows = await getDatabase()
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.tenantId, tenantId),
        or(eq(invoices.status, "open"), eq(invoices.status, "past_due")),
      ),
    );
  for (const row of rows) {
    try {
      await payInvoice(tenantId, row.id);
    } catch {
      // A declined card must still stay on file; billing retries later.
    }
  }
}
