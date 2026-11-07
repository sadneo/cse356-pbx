import { describe, expect, it } from 'vitest';
import {
  classifyCharge,
  customerCharge,
  intlCustomerRateCents,
  longestPrefixRate,
  vendorCostCents,
} from './rate';

const rates = [
  { prefix: '1', ratePerMinute: 0.01 },
  { prefix: '1201', ratePerMinute: 0.015 },
  { prefix: '44', ratePerMinute: 0.02 },
];

describe('longestPrefixRate', () => {
  it('picks the longest matching prefix', () => {
    expect(longestPrefixRate(rates, '+12015550101')).toBe(0.015);
    expect(longestPrefixRate(rates, '+12125550101')).toBe(0.01);
    expect(longestPrefixRate(rates, '+442071838750')).toBe(0.02);
    expect(longestPrefixRate(rates, '+821012345678')).toBeNull();
  });
});

describe('vendorCostCents', () => {
  it('charges the vendor per second of answered time', () => {
    expect(vendorCostCents(0.01, 60)).toBe(1);
    expect(vendorCostCents(0.01, 30)).toBe(1);
    expect(vendorCostCents(0.01, 0)).toBe(0);
  });
});

describe('intlCustomerRateCents', () => {
  it('is at least 6 cents and 6 times the vendor rate', () => {
    expect(intlCustomerRateCents(0.01)).toBe(6);
    expect(intlCustomerRateCents(0.02)).toBe(12);
  });
});

describe('customerCharge', () => {
  it('uses included US seconds before overage', () => {
    const first = customerCharge({
      kind: 'us',
      answeredSec: 60,
      usOveragePerMinuteCents: 5,
      incomingTollFreePerMinuteCents: 5,
      intlPerMinuteCents: 12,
      includedUsSecondsRemaining: 120,
    });
    expect(first).toEqual({ billableSec: 60, chargeCents: 0, includedUsSecondsUsed: 60 });

    const over = customerCharge({
      kind: 'us',
      answeredSec: 60,
      usOveragePerMinuteCents: 5,
      incomingTollFreePerMinuteCents: 5,
      intlPerMinuteCents: 12,
      includedUsSecondsRemaining: 0,
    });
    expect(over.billableSec).toBe(60);
    expect(over.chargeCents).toBe(5);
    expect(over.includedUsSecondsUsed).toBe(0);
  });

  it('charges international and incoming toll-free in full', () => {
    const intl = customerCharge({
      kind: 'intl',
      answeredSec: 30,
      usOveragePerMinuteCents: 5,
      incomingTollFreePerMinuteCents: 5,
      intlPerMinuteCents: 12,
      includedUsSecondsRemaining: 999,
    });
    expect(intl.billableSec).toBe(30);
    expect(intl.chargeCents).toBe(6);
    expect(intl.includedUsSecondsUsed).toBe(0);
  });

  it('does not charge internal or unanswered calls', () => {
    expect(
      customerCharge({
        kind: 'free',
        answeredSec: 90,
        usOveragePerMinuteCents: 5,
        incomingTollFreePerMinuteCents: 5,
        intlPerMinuteCents: 12,
        includedUsSecondsRemaining: 0,
      }).chargeCents,
    ).toBe(0);
  });
});

describe('classifyCharge', () => {
  it('maps direction and vendor onto a charge kind', () => {
    expect(classifyCharge({ direction: 'outgoing', vendor: 'us', didKind: null })).toBe('us');
    expect(classifyCharge({ direction: 'outgoing', vendor: 'intl', didKind: null })).toBe('intl');
    expect(classifyCharge({ direction: 'incoming', vendor: null, didKind: 'toll_free' })).toBe(
      'incoming_toll_free',
    );
    expect(classifyCharge({ direction: 'incoming', vendor: null, didKind: 'local' })).toBe('free');
    expect(classifyCharge({ direction: 'internal', vendor: null, didKind: null })).toBe('free');
  });
});
