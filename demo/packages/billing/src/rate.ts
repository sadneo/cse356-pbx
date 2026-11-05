import { billableSeconds, centsForSeconds } from './increment';

export type CallChargeKind = 'us' | 'intl' | 'incoming_toll_free' | 'free';

export interface PrefixRate {
  prefix: string;
  ratePerMinute: number;
}

/** Longest prefix of the E.164 digits (no plus) that has a rate. */
export function longestPrefixRate(rates: PrefixRate[], e164: string): number | null {
  const digits = e164.startsWith('+') ? e164.slice(1) : e164;
  let best: { prefix: string; ratePerMinute: number } | null = null;
  for (const row of rates) {
    if (!digits.startsWith(row.prefix)) continue;
    if (!best || row.prefix.length > best.prefix.length) best = row;
  }
  return best ? best.ratePerMinute : null;
}

/** What we pay the PSTN vendor: they charge per second of answered time. */
export function vendorCostCents(ratePerMinute: number, answeredSec: number): number {
  if (answeredSec <= 0 || ratePerMinute <= 0) return 0;
  return Math.round(ratePerMinute * (answeredSec / 60) * 100);
}

/**
 * Customer price for international: 6× the vendor rate, at least 6 cents per minute (the
 * spec ceiling is also the default we charge).
 */
export function intlCustomerRateCents(vendorRatePerMinute: number): number {
  return Math.max(6, Math.ceil(vendorRatePerMinute * 100 * 6));
}

export interface CustomerChargeInput {
  kind: CallChargeKind;
  answeredSec: number;
  usOveragePerMinuteCents: number;
  incomingTollFreePerMinuteCents: number;
  intlPerMinuteCents: number;
  /** Unused included US seconds at the start of this call. */
  includedUsSecondsRemaining: number;
}

export interface CustomerCharge {
  billableSec: number;
  chargeCents: number;
  includedUsSecondsUsed: number;
}

/** Customer charge after 30/6 increment and the shared US included-minute pool. */
export function customerCharge(input: CustomerChargeInput): CustomerCharge {
  const billableSec = billableSeconds(input.answeredSec);
  if (billableSec === 0 || input.kind === 'free') {
    return { billableSec, chargeCents: 0, includedUsSecondsUsed: 0 };
  }
  if (input.kind === 'incoming_toll_free') {
    return {
      billableSec,
      chargeCents: centsForSeconds(billableSec, input.incomingTollFreePerMinuteCents),
      includedUsSecondsUsed: 0,
    };
  }
  if (input.kind === 'intl') {
    return {
      billableSec,
      chargeCents: centsForSeconds(billableSec, input.intlPerMinuteCents),
      includedUsSecondsUsed: 0,
    };
  }

  const included = Math.min(billableSec, Math.max(0, input.includedUsSecondsRemaining));
  const overage = billableSec - included;
  return {
    billableSec,
    chargeCents: centsForSeconds(overage, input.usOveragePerMinuteCents),
    includedUsSecondsUsed: included,
  };
}

export function classifyCharge(options: {
  direction: 'incoming' | 'outgoing' | 'internal';
  vendor: 'us' | 'intl' | null;
  didKind: 'local' | 'toll_free' | null;
}): CallChargeKind {
  if (options.direction === 'outgoing' && options.vendor === 'intl') return 'intl';
  if (options.direction === 'outgoing' && options.vendor === 'us') return 'us';
  if (options.direction === 'incoming' && options.didKind === 'toll_free') {
    return 'incoming_toll_free';
  }
  return 'free';
}
