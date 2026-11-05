import { describe, expect, it } from 'vitest';
import { billableSeconds, centsForSeconds } from './increment';

describe('billableSeconds', () => {
  it('is free when nobody answered', () => {
    expect(billableSeconds(0)).toBe(0);
    expect(billableSeconds(-1)).toBe(0);
  });

  it('bills the first 30 seconds in full', () => {
    expect(billableSeconds(1)).toBe(30);
    expect(billableSeconds(30)).toBe(30);
  });

  it('then steps by 6 seconds', () => {
    expect(billableSeconds(31)).toBe(36);
    expect(billableSeconds(36)).toBe(36);
    expect(billableSeconds(37)).toBe(42);
    expect(billableSeconds(60)).toBe(60);
  });
});

describe('centsForSeconds', () => {
  it('rounds up to a whole cent', () => {
    expect(centsForSeconds(6, 5)).toBe(1);
    expect(centsForSeconds(60, 5)).toBe(5);
    expect(centsForSeconds(0, 5)).toBe(0);
  });
});
