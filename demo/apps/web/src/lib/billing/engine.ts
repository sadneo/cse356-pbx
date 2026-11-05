import {
  classifyCharge,
  customerCharge,
  intlCustomerRateCents,
  longestPrefixRate,
  pastDueAt,
  periodContaining,
  prorateCents,
  vendorCostCents,
  weekdayInZone,
  type CallChargeKind,
  type PrefixRate,
} from '@pbx/billing';
import {
  type Database,
  and,
  billingPeriods,
  callLogs,
  count,
  eq,
  extensions,
  getDatabase,
  gte,
  invoiceLines,
  invoices,
  isExternalDial,
  isNull,
  lt,
  normalizeDialedNumber,
  or,
  phoneNumbers,
  plans,
  priceCatalog,
  pstnRates,
  pstnVendorFor,
  sql,
  tenants,
  toE164,
} from '@pbx/db';
import { syncPstnRateDecks } from '@/lib/billing/rate-deck';
import { payInvoice } from '@/lib/v1/services/billing';

export interface RatedCall {
  direction: 'incoming' | 'outgoing' | 'internal';
  vendor: 'us' | 'intl' | null;
  didNumber: string | null;
  billableSec: number;
  costCents: number;
  chargeCents: number;
}

async function catalog(db: Database) {
  const [row] = await db.select().from(priceCatalog).where(eq(priceCatalog.id, 'default')).limit(1);
  return row;
}

async function loadPlan(db: Database, planId: string | null) {
  if (!planId) return null;
  const [row] = await db.select().from(plans).where(eq(plans.id, planId)).limit(1);
  return row ?? null;
}

async function ratesFor(db: Database, vendor: 'us' | 'intl'): Promise<PrefixRate[]> {
  const rows = await db
    .select({ prefix: pstnRates.prefix, ratePerMinute: pstnRates.ratePerMinute })
    .from(pstnRates)
    .where(eq(pstnRates.vendor, vendor));
  return rows.map((row) => ({ prefix: row.prefix, ratePerMinute: Number(row.ratePerMinute) }));
}

export async function ensureCurrentPeriod(
  db: Database,
  tenant: { id: string; timezone: string; createdAt: Date; planId: string | null },
  now = new Date(),
) {
  const signupWeekday = weekdayInZone(tenant.createdAt, tenant.timezone);
  const window = periodContaining(now, tenant.timezone, signupWeekday);
  const [existing] = await db
    .select()
    .from(billingPeriods)
    .where(
      and(eq(billingPeriods.tenantId, tenant.id), eq(billingPeriods.startsAt, window.startsAt)),
    )
    .limit(1);
  if (existing) return existing;
  const [created] = await db
    .insert(billingPeriods)
    .values({
      tenantId: tenant.id,
      planId: tenant.planId,
      startsAt: window.startsAt,
      endsAt: window.endsAt,
    })
    .returning();
  if (!created) throw new Error('Billing period insert returned no row');
  return created;
}

async function includedUsSecondsUsed(
  db: Database,
  tenantId: string,
  from: Date,
  to: Date,
): Promise<number> {
  const [row] = await db
    .select({
      used: sql<number>`coalesce(sum(${callLogs.billableSec}), 0)`,
    })
    .from(callLogs)
    .where(
      and(
        eq(callLogs.tenantId, tenantId),
        eq(callLogs.direction, 'outgoing'),
        eq(callLogs.vendor, 'us'),
        gte(callLogs.startedAt, from),
        lt(callLogs.startedAt, to),
      ),
    );
  return Number(row?.used ?? 0);
}

function toDigitsE164(value: string | null): string | null {
  if (!value) return null;
  return normalizeDialedNumber(value) ?? toE164(value);
}

export async function rateCall(
  db: Database,
  input: {
    tenantId: string;
    startedAt: Date;
    answeredSec: number;
    destination: string | null;
    didNumber: string | null;
    directionHint: 'incoming' | 'outgoing' | 'internal' | null;
    billNumber: string | null;
  },
): Promise<RatedCall> {
  const billE164 =
    input.billNumber && isExternalDial(input.billNumber) ? toDigitsE164(input.billNumber) : null;
  const destE164 = toDigitsE164(input.destination);
  const didE164 = toDigitsE164(input.didNumber);

  let direction = input.directionHint;
  if (!direction) {
    if (billE164 || (input.destination && isExternalDial(input.destination))) {
      direction = 'outgoing';
    } else if (didE164) {
      direction = 'incoming';
    } else {
      direction = 'internal';
    }
  }

  const originalDirection = direction;
  if (billE164 && (direction === 'incoming' || direction === 'internal')) {
    direction = 'outgoing';
  }

  const pstnE164 = billE164 ?? (direction === 'outgoing' ? destE164 : null);
  const vendor = pstnE164 ? pstnVendorFor(pstnE164) : null;

  const [did] = didE164
    ? await db
        .select({ kind: phoneNumbers.kind })
        .from(phoneNumbers)
        .where(eq(phoneNumbers.e164, didE164))
        .limit(1)
    : [undefined];
  const didKind = did?.kind ?? null;
  const kind: CallChargeKind = classifyCharge({
    direction,
    vendor,
    didKind: direction === 'incoming' ? didKind : null,
  });

  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, input.tenantId)).limit(1);
  const prices = (await catalog(db)) ?? {
    usOveragePerMinuteCents: 0,
    incomingTollFreePerMinuteCents: 0,
  };
  const plan = tenant ? await loadPlan(db, tenant.planId) : null;
  const period = tenant ? await ensureCurrentPeriod(db, tenant, input.startedAt) : null;
  const used = period
    ? await includedUsSecondsUsed(db, input.tenantId, period.startsAt, period.endsAt)
    : 0;
  const includedRemaining = Math.max(0, (plan?.includedUsMinutes ?? 0) * 60 - used);

  const vendorRate =
    vendor && pstnE164 ? longestPrefixRate(await ratesFor(db, vendor), pstnE164) : null;
  const intlRate = vendorRate !== null ? intlCustomerRateCents(vendorRate) : 6;
  const charged = customerCharge({
    kind,
    answeredSec: input.answeredSec,
    usOveragePerMinuteCents: prices.usOveragePerMinuteCents,
    incomingTollFreePerMinuteCents: prices.incomingTollFreePerMinuteCents,
    intlPerMinuteCents: intlRate,
    includedUsSecondsRemaining: includedRemaining,
  });
  const costCents = vendorRate !== null ? vendorCostCents(vendorRate, input.answeredSec) : 0;

  if (didKind === 'toll_free' && originalDirection === 'incoming' && billE164) {
    const inbound = customerCharge({
      kind: 'incoming_toll_free',
      answeredSec: input.answeredSec,
      usOveragePerMinuteCents: prices.usOveragePerMinuteCents,
      incomingTollFreePerMinuteCents: prices.incomingTollFreePerMinuteCents,
      intlPerMinuteCents: intlRate,
      includedUsSecondsRemaining: 0,
    });
    charged.chargeCents += inbound.chargeCents;
  }

  return {
    direction,
    vendor,
    didNumber: didE164,
    billableSec: charged.billableSec,
    costCents,
    chargeCents: charged.chargeCents,
  };
}

async function insertInvoice(
  db: Database,
  input: {
    tenantId: string;
    periodId: string | null;
    dueAt: Date;
    lines: {
      kind: 'plan' | 'extension' | 'number' | 'addon' | 'usage' | 'credit';
      description: string;
      quantity?: number;
      amountCents: number;
      callLogId?: string | null;
    }[];
  },
) {
  const subtotal = input.lines.reduce((sum, line) => sum + line.amountCents, 0);
  const [invoice] = await db
    .insert(invoices)
    .values({
      tenantId: input.tenantId,
      periodId: input.periodId,
      status: 'open',
      subtotalCents: subtotal,
      totalCents: subtotal,
      dueAt: input.dueAt,
    })
    .returning();
  if (!invoice) throw new Error('Invoice insert returned no row');
  if (input.lines.length > 0) {
    await db.insert(invoiceLines).values(
      input.lines.map((line) => ({
        invoiceId: invoice.id,
        kind: line.kind,
        description: line.description,
        quantity: line.quantity ?? 1,
        amountCents: line.amountCents,
        callLogId: line.callLogId ?? null,
      })),
    );
  }
  return invoice;
}

export async function chargeImmediate(
  tenantId: string,
  lines: {
    kind: 'plan' | 'extension' | 'number' | 'addon';
    description: string;
    amountCents: number;
  }[],
  now = new Date(),
): Promise<void> {
  const billed = lines.filter((line) => line.amountCents > 0);
  if (billed.length === 0) return;
  const db = getDatabase();
  const invoice = await insertInvoice(db, {
    tenantId,
    periodId: null,
    dueAt: pastDueAt(now),
    lines: billed,
  });
  try {
    await payInvoice(tenantId, invoice.id);
  } catch {
    // Card missing or declined: the open invoice is retried on tick and when a card is saved.
  }
}

export async function openFirstPeriod(tenantId: string, now = new Date()): Promise<void> {
  const db = getDatabase();
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!tenant) return;
  const period = await ensureCurrentPeriod(db, tenant, now);
  const plan = await loadPlan(db, tenant.planId);
  if (!plan) return;
  const amount = prorateCents(plan.feeCents, now, period.startsAt, period.endsAt);
  await chargeImmediate(
    tenantId,
    [
      {
        kind: 'plan',
        description: `${plan.name} (prorated to period end)`,
        amountCents: amount,
      },
    ],
    now,
  );
}

export async function chargeNumberPurchase(
  tenantId: string,
  kind: 'local' | 'toll_free',
  e164: string,
  now = new Date(),
): Promise<Date | null> {
  const db = getDatabase();
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!tenant) return null;
  const period = await ensureCurrentPeriod(db, tenant, now);
  const prices = await catalog(db);
  const full =
    kind === 'toll_free' ? (prices?.tollFreeNumberCents ?? 0) : (prices?.localNumberCents ?? 0);
  const amount = prorateCents(full, now, period.startsAt, period.endsAt);
  await chargeImmediate(
    tenantId,
    [
      {
        kind: 'number',
        description: `${kind === 'toll_free' ? 'Toll-free' : 'Local'} number ${e164} (prorated)`,
        amountCents: amount,
      },
    ],
    now,
  );
  return period.endsAt;
}

export async function chargeAddonToggle(
  tenantId: string,
  addon: 'international' | 'recording',
  enabling: boolean,
  now = new Date(),
): Promise<void> {
  if (!enabling) return;
  const db = getDatabase();
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!tenant) return;
  const already = addon === 'international' ? tenant.internationalEnabled : tenant.recordingEnabled;
  if (already) return;
  const period = await ensureCurrentPeriod(db, tenant, now);
  const prices = await catalog(db);
  const full =
    addon === 'international'
      ? (prices?.internationalAddonCents ?? 0)
      : (prices?.recordingAddonCents ?? 0);
  const amount = prorateCents(full, now, period.startsAt, period.endsAt);
  await chargeImmediate(
    tenantId,
    [
      {
        kind: 'addon',
        description: `${addon === 'international' ? 'International calling' : 'Call recording'} (prorated)`,
        amountCents: amount,
      },
    ],
    now,
  );
}

export async function chargeExtraExtensionIfNeeded(
  tenantId: string,
  now = new Date(),
): Promise<void> {
  const db = getDatabase();
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!tenant) return;
  const plan = await loadPlan(db, tenant.planId);
  const [counted] = await db
    .select({ total: count() })
    .from(extensions)
    .where(eq(extensions.tenantId, tenantId));
  const used = counted?.total ?? 0;
  const included = plan?.includedExtensions ?? 0;
  if (used <= included + tenant.extraExtensionSlots) return;

  const period = await ensureCurrentPeriod(db, tenant, now);
  const prices = await catalog(db);
  const amount = prorateCents(
    prices?.extraExtensionCents ?? 0,
    now,
    period.startsAt,
    period.endsAt,
  );
  await db
    .update(tenants)
    .set({ extraExtensionSlots: tenant.extraExtensionSlots + 1, updatedAt: now })
    .where(eq(tenants.id, tenantId));
  await chargeImmediate(
    tenantId,
    [
      {
        kind: 'extension',
        description: 'Extra extension slot (prorated)',
        amountCents: amount,
      },
    ],
    now,
  );
}

async function recurringLines(db: Database, tenant: typeof tenants.$inferSelect, periodEnd: Date) {
  const lines: {
    kind: 'plan' | 'extension' | 'number' | 'addon';
    description: string;
    quantity?: number;
    amountCents: number;
  }[] = [];
  const plan = await loadPlan(db, tenant.planId);
  const prices = await catalog(db);
  if (plan) {
    lines.push({ kind: 'plan', description: plan.name, amountCents: plan.feeCents });
  }
  if (tenant.extraExtensionSlots > 0 && prices) {
    lines.push({
      kind: 'extension',
      description: 'Extra extension slots',
      quantity: tenant.extraExtensionSlots,
      amountCents: tenant.extraExtensionSlots * prices.extraExtensionCents,
    });
  }
  if (tenant.internationalEnabled && prices) {
    lines.push({
      kind: 'addon',
      description: 'International calling',
      amountCents: prices.internationalAddonCents,
    });
  }
  if (tenant.recordingEnabled && prices) {
    lines.push({
      kind: 'addon',
      description: 'Call recording',
      amountCents: prices.recordingAddonCents,
    });
  }
  const numbers = await db
    .select()
    .from(phoneNumbers)
    .where(and(eq(phoneNumbers.tenantId, tenant.id), isNull(phoneNumbers.releasedAt)));
  for (const number of numbers) {
    if (!prices) break;
    const amount =
      number.kind === 'toll_free' ? prices.tollFreeNumberCents : prices.localNumberCents;
    lines.push({
      kind: 'number',
      description: `${number.kind === 'toll_free' ? 'Toll-free' : 'Local'} number ${number.e164}`,
      amountCents: amount,
    });
    await db
      .update(phoneNumbers)
      .set({ paidThrough: periodEnd })
      .where(eq(phoneNumbers.id, number.id));
  }
  return lines;
}

async function usageLines(
  db: Database,
  tenant: typeof tenants.$inferSelect,
  period: typeof billingPeriods.$inferSelect,
) {
  const plan = await loadPlan(db, tenant.planId);
  const includedMinutes = plan?.includedUsMinutes ?? 0;
  const usedSec = await includedUsSecondsUsed(db, tenant.id, period.startsAt, period.endsAt);
  const usedMinutes = Math.ceil(usedSec / 60);
  const lines: {
    kind: 'usage';
    description: string;
    amountCents: number;
    callLogId?: string | null;
  }[] = [
    {
      kind: 'usage',
      description: `US included minutes used: ${Math.min(usedMinutes, includedMinutes)} of ${includedMinutes}`,
      amountCents: 0,
    },
  ];
  const calls = await db
    .select()
    .from(callLogs)
    .where(
      and(
        eq(callLogs.tenantId, tenant.id),
        gte(callLogs.startedAt, period.startsAt),
        lt(callLogs.startedAt, period.endsAt),
      ),
    );
  for (const call of calls) {
    if (call.chargeCents <= 0) continue;
    lines.push({
      kind: 'usage',
      description: `${call.direction ?? 'call'} ${call.calleeNumber ?? ''} (${call.billableSec}s)`,
      amountCents: call.chargeCents,
      callLogId: call.id,
    });
  }
  return lines;
}

export async function invoiceEndedPeriod(
  db: Database,
  period: typeof billingPeriods.$inferSelect,
  now = new Date(),
): Promise<void> {
  if (period.invoicedAt) return;
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, period.tenantId)).limit(1);
  if (!tenant) return;
  const next = await ensureCurrentPeriod(db, tenant, period.endsAt);
  const usage = await usageLines(db, tenant, period);
  const recurring = await recurringLines(db, tenant, next.endsAt);
  const invoice = await insertInvoice(db, {
    tenantId: tenant.id,
    periodId: period.id,
    dueAt: pastDueAt(period.endsAt),
    lines: [...recurring, ...usage],
  });
  await db.update(billingPeriods).set({ invoicedAt: now }).where(eq(billingPeriods.id, period.id));
  try {
    await payInvoice(tenant.id, invoice.id);
  } catch {
    // Retried by the billing tick and when a new card is saved.
  }
}

export async function markPastDue(db: Database, now = new Date()): Promise<void> {
  const overdue = await db
    .select()
    .from(invoices)
    .where(
      and(
        or(eq(invoices.status, 'open'), eq(invoices.status, 'past_due')),
        lt(invoices.dueAt, now),
      ),
    );
  const tenantsToBlock = new Set<string>();
  for (const invoice of overdue) {
    if (invoice.status !== 'past_due') {
      await db.update(invoices).set({ status: 'past_due' }).where(eq(invoices.id, invoice.id));
    }
    tenantsToBlock.add(invoice.tenantId);
  }
  for (const tenantId of tenantsToBlock) {
    await db
      .update(tenants)
      .set({ status: 'past_due', updatedAt: now })
      .where(eq(tenants.id, tenantId));
  }
}

export async function runBillingTick(now = new Date()): Promise<{ invoiced: number }> {
  await syncPstnRateDecks({ force: true });
  const db = getDatabase();
  const accounts = await db.select().from(tenants);
  for (const tenant of accounts) {
    await ensureCurrentPeriod(db, tenant, now);
  }
  const ended = await db
    .select()
    .from(billingPeriods)
    .where(and(isNull(billingPeriods.invoicedAt), lt(billingPeriods.endsAt, now)));
  for (const period of ended) {
    await invoiceEndedPeriod(db, period, now);
  }
  await markPastDue(db, now);
  const unpaid = await db
    .select({ id: invoices.id, tenantId: invoices.tenantId })
    .from(invoices)
    .where(or(eq(invoices.status, 'open'), eq(invoices.status, 'past_due')));
  for (const row of unpaid) {
    try {
      await payInvoice(row.tenantId, row.id);
    } catch {
      // Keep retrying on the next tick.
    }
  }
  return { invoiced: ended.length };
}

export async function runBillingTickForTenant(tenantId: string, now = new Date()): Promise<void> {
  const db = getDatabase();
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!tenant) return;
  await ensureCurrentPeriod(db, tenant, now);
  const ended = await db
    .select()
    .from(billingPeriods)
    .where(
      and(
        eq(billingPeriods.tenantId, tenantId),
        isNull(billingPeriods.invoicedAt),
        lt(billingPeriods.endsAt, now),
      ),
    );
  for (const period of ended) {
    await invoiceEndedPeriod(db, period, now);
  }
  await markPastDue(db, now);
}
