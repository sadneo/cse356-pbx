import {
  and,
  asc,
  billingPeriods,
  count,
  desc,
  eq,
  getDatabase,
  hashPassword,
  inArray,
  invoiceLines,
  invoices,
  memberships,
  plans,
  priceCatalog,
  pstnRates,
  tenants,
  users,
  verifyPassword,
} from '@pbx/db';
import { pageOffset, toPaged, type ListPage, type Paged } from '@/lib/pagination';
import { chargeAddonToggle, openFirstPeriod, runBillingTickForTenant } from '@/lib/billing/engine';
import { customerDestinationRates, syncPstnRateDecks } from '@/lib/billing/rate-deck';
import { isUniqueViolation } from '@/lib/db-errors';
import { getServerEnv } from '@/lib/env';
import { createTenantForUser } from '@/lib/tenants';
import {
  businessNameSchema,
  emailSchema,
  passwordSchema,
  personNameSchema,
  timezoneSchema,
} from '@/lib/validation';
import { z } from 'zod';
import { conflict, forbidden, notFound } from '../errors';
import { iso } from '../serialize';
import { createSetupIntent, ensureStripeCustomer } from './billing';
import { createApiKey, createLoginApiKey } from './keys';

export const signupSchema = z.object({
  name: personNameSchema,
  email: emailSchema,
  password: passwordSchema,
  businessName: businessNameSchema,
  timezone: timezoneSchema,
});

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Enter your password').max(200),
});

export const addUserSchema = z.object({
  name: personNameSchema,
  email: emailSchema,
  password: passwordSchema,
  role: z.enum(['admin', 'member']).default('member'),
});

/**
 * Time zone is fixed at signup. Extra extension slots are purchased by creating an extension
 * beyond the plan included count, not by patching this field.
 */
export const updateAccountSchema = z
  .object({
    name: businessNameSchema.optional(),
    internationalCalling: z.boolean().optional(),
    callRecording: z.boolean().optional(),
    timezone: z.unknown().optional(),
    extraExtensionSlots: z.unknown().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.timezone !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['timezone'],
        message: 'Time zone is fixed at signup and cannot be changed.',
      });
    }
    if (value.extraExtensionSlots !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['extraExtensionSlots'],
        message:
          'Extra extension slots are added by creating an extension beyond the plan included count.',
      });
    }
  })
  .transform(({ timezone: _timezone, extraExtensionSlots: _slots, ...fields }) => fields);

/** Hash compared when the email is unknown, so login timing does not leak existence. */
let dummyHash: Promise<string> | undefined;

export function presentAccount(
  tenant: typeof tenants.$inferSelect,
  plan: typeof plans.$inferSelect | null,
) {
  return {
    id: tenant.id,
    name: tenant.name,
    timezone: tenant.timezone,
    /** `active` can place outbound calls; `past_due` is blocked until the overdue invoice is paid. */
    status: tenant.status,
    sipDomain: tenant.sipDomain,
    internationalCalling: tenant.internationalEnabled,
    callRecording: tenant.recordingEnabled,
    extraExtensionSlots: tenant.extraExtensionSlots,
    plan: plan
      ? {
          id: plan.id,
          name: plan.name,
          feeCents: plan.feeCents,
          includedExtensions: plan.includedExtensions,
          includedUsMinutes: plan.includedUsMinutes,
        }
      : null,
    createdAt: iso(tenant.createdAt),
  };
}

export async function getAccount(tenantId: string) {
  const db = getDatabase();
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!tenant) throw notFound('Unknown account');
  const [plan] = tenant.planId
    ? await db.select().from(plans).where(eq(plans.id, tenant.planId)).limit(1)
    : [null];
  return presentAccount(tenant, plan ?? null);
}

export async function updateAccount(tenantId: string, input: z.infer<typeof updateAccountSchema>) {
  if (
    input.name === undefined &&
    input.internationalCalling === undefined &&
    input.callRecording === undefined
  ) {
    return getAccount(tenantId);
  }
  if (input.internationalCalling === true) {
    await chargeAddonToggle(tenantId, 'international', true);
  }
  if (input.callRecording === true) {
    await chargeAddonToggle(tenantId, 'recording', true);
  }
  await getDatabase()
    .update(tenants)
    .set({
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.internationalCalling !== undefined
        ? { internationalEnabled: input.internationalCalling }
        : {}),
      ...(input.callRecording !== undefined ? { recordingEnabled: input.callRecording } : {}),
      updatedAt: new Date(),
    })
    .where(eq(tenants.id, tenantId));
  return getAccount(tenantId);
}

export async function signupAccount(input: z.infer<typeof signupSchema>) {
  if (!getServerEnv().ALLOW_REGISTRATION) {
    throw forbidden('Sign-up is disabled on this server.');
  }
  const db = getDatabase();
  try {
    const [user] = await db
      .insert(users)
      .values({
        email: input.email,
        name: input.name,
        passwordHash: await hashPassword(input.password),
      })
      .returning();
    if (!user) throw new Error('User insert returned no row');
    const tenant = await createTenantForUser(db, {
      userId: user.id,
      name: input.businessName,
      timezone: input.timezone,
    });
    const key = await createApiKey(tenant.id, 'default');
    await openFirstPeriod(tenant.id);
    const customerId = await ensureStripeCustomer(tenant.id, user.email, input.businessName);
    const setupIntentClientSecret = customerId
      ? (await createSetupIntent(tenant.id)).setupIntentClientSecret
      : null;
    return {
      account: await getAccount(tenant.id),
      user: { id: user.id, email: user.email, name: user.name, role: 'owner' as const },
      apiKey: key.apiKey,
      apiKeyId: key.id,
      /**
       * Stripe.js uses this SetupIntent client_secret to collect the card in the browser so the
       * number never reaches this server. Null until the payment gateway is configured.
       */
      setupIntentClientSecret,
    };
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict('An account with this email already exists.', { email: 'Already registered' });
    }
    throw error;
  }
}

export async function loginForApiKey(input: z.infer<typeof loginSchema>) {
  const db = getDatabase();
  const [user] = await db.select().from(users).where(eq(users.email, input.email)).limit(1);
  dummyHash ??= hashPassword('not-a-real-password');
  const valid = await verifyPassword(input.password, user?.passwordHash ?? (await dummyHash));
  if (!user || !valid) throw forbidden('Email or password is incorrect.');

  const [membership] = await db
    .select({ tenantId: memberships.tenantId, role: memberships.role })
    .from(memberships)
    .where(eq(memberships.userId, user.id))
    .limit(1);
  if (!membership) throw forbidden('This user has no business yet.');
  if (membership.role !== 'owner' && membership.role !== 'admin') {
    throw forbidden('Only owners and admins can create an API key by logging in.');
  }

  const key = await createLoginApiKey(membership.tenantId);
  return {
    account: await getAccount(membership.tenantId),
    user: { id: user.id, email: user.email, name: user.name, role: membership.role },
    apiKey: key.apiKey,
    apiKeyId: key.id,
  };
}

export async function getPrices() {
  await syncPstnRateDecks();
  const db = getDatabase();
  const [plan] = await db.select().from(plans).where(eq(plans.isDefault, true)).limit(1);
  const [catalog] = await db
    .select()
    .from(priceCatalog)
    .where(eq(priceCatalog.id, 'default'))
    .limit(1);
  const rates = await db
    .select({
      vendor: pstnRates.vendor,
      prefix: pstnRates.prefix,
      ratePerMinute: pstnRates.ratePerMinute,
    })
    .from(pstnRates);
  const usOveragePerMinuteCents = catalog?.usOveragePerMinuteCents ?? 0;
  return {
    plan: plan
      ? {
          name: plan.name,
          feeCents: plan.feeCents,
          includedExtensions: plan.includedExtensions,
          includedUsMinutes: plan.includedUsMinutes,
        }
      : null,
    extraExtensionCents: catalog?.extraExtensionCents ?? 0,
    localNumberCents: catalog?.localNumberCents ?? 0,
    tollFreeNumberCents: catalog?.tollFreeNumberCents ?? 0,
    internationalCallingCents: catalog?.internationalAddonCents ?? 0,
    callRecordingCents: catalog?.recordingAddonCents ?? 0,
    usOveragePerMinuteCents,
    incomingTollFreePerMinuteCents: catalog?.incomingTollFreePerMinuteCents ?? 0,
    destinationRates: customerDestinationRates(
      rates.map((row) => ({
        vendor: row.vendor,
        prefix: row.prefix,
        ratePerMinute: Number(row.ratePerMinute),
      })),
      usOveragePerMinuteCents,
    ),
  };
}

function presentInvoice(
  row: typeof invoices.$inferSelect,
  lines: (typeof invoiceLines.$inferSelect)[],
  period: typeof billingPeriods.$inferSelect | null,
) {
  return {
    id: row.id,
    status: row.status,
    subtotalCents: row.subtotalCents,
    totalCents: row.totalCents,
    dueAt: iso(row.dueAt),
    paidAt: iso(row.paidAt),
    createdAt: iso(row.createdAt),
    periodStartsAt: iso(period?.startsAt),
    periodEndsAt: iso(period?.endsAt),
    lines: lines.map((line) => ({
      id: line.id,
      kind: line.kind,
      description: line.description,
      quantity: line.quantity,
      amountCents: line.amountCents,
      callLogId: line.callLogId,
    })),
  };
}

export async function listInvoices(tenantId: string, page: ListPage) {
  await runBillingTickForTenant(tenantId);
  const db = getDatabase();
  const where = eq(invoices.tenantId, tenantId);
  const [[total], rows] = await Promise.all([
    db.select({ total: count() }).from(invoices).where(where),
    db
      .select()
      .from(invoices)
      .where(where)
      .orderBy(desc(invoices.createdAt))
      .limit(page.pageSize)
      .offset(pageOffset(page.page, page.pageSize)),
  ]);
  const ids = rows.map((row) => row.id);
  const lines =
    ids.length === 0
      ? []
      : await db.select().from(invoiceLines).where(inArray(invoiceLines.invoiceId, ids));
  const periodIds = [
    ...new Set(rows.map((row) => row.periodId).filter((id): id is string => Boolean(id))),
  ];
  const periods =
    periodIds.length === 0
      ? []
      : await db.select().from(billingPeriods).where(inArray(billingPeriods.id, periodIds));
  const linesByInvoice = new Map<string, (typeof invoiceLines.$inferSelect)[]>();
  for (const line of lines) {
    const list = linesByInvoice.get(line.invoiceId) ?? [];
    list.push(line);
    linesByInvoice.set(line.invoiceId, list);
  }
  const periodById = new Map(periods.map((period) => [period.id, period]));
  return toPaged(
    page,
    total?.total ?? 0,
    rows.map((row) =>
      presentInvoice(
        row,
        linesByInvoice.get(row.id) ?? [],
        row.periodId ? (periodById.get(row.periodId) ?? null) : null,
      ),
    ),
  );
}

export async function getInvoice(tenantId: string, invoiceId: string) {
  await runBillingTickForTenant(tenantId);
  const db = getDatabase();
  const [row] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, invoiceId), eq(invoices.tenantId, tenantId)))
    .limit(1);
  if (!row) throw notFound('Unknown invoice');
  const lines = await db.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, row.id));
  const [period] = row.periodId
    ? await db.select().from(billingPeriods).where(eq(billingPeriods.id, row.periodId)).limit(1)
    : [null];
  return presentInvoice(row, lines, period ?? null);
}

function presentUserRow(row: {
  id: string;
  email: string;
  name: string;
  role: (typeof memberships.$inferSelect)['role'];
  createdAt: Date;
}) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    createdAt: iso(row.createdAt),
  };
}

export async function listUsers(tenantId: string): Promise<ReturnType<typeof presentUserRow>[]>;
export async function listUsers(
  tenantId: string,
  page: ListPage,
): Promise<Paged<ReturnType<typeof presentUserRow>>>;
export async function listUsers(tenantId: string, page?: ListPage) {
  const db = getDatabase();
  const where = eq(memberships.tenantId, tenantId);
  const select = db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      role: memberships.role,
      createdAt: users.createdAt,
    })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(where)
    .orderBy(asc(memberships.role), asc(users.email));

  if (!page) {
    const rows = await select;
    return rows.map(presentUserRow);
  }

  const [[total], rows] = await Promise.all([
    db.select({ total: count() }).from(memberships).where(where),
    select.limit(page.pageSize).offset(pageOffset(page.page, page.pageSize)),
  ]);
  return toPaged(page, total?.total ?? 0, rows.map(presentUserRow));
}

export async function addUser(tenantId: string, input: z.infer<typeof addUserSchema>) {
  const db = getDatabase();
  try {
    const [user] = await db
      .insert(users)
      .values({
        email: input.email,
        name: input.name,
        passwordHash: await hashPassword(input.password),
      })
      .returning({ id: users.id, email: users.email, name: users.name });
    if (!user) throw new Error('User insert returned no row');
    await db.insert(memberships).values({
      userId: user.id,
      tenantId,
      role: input.role,
    });
    return { id: user.id, email: user.email, name: user.name, role: input.role };
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw conflict('A user with this email already exists.', { email: 'Already registered' });
    }
    throw error;
  }
}
