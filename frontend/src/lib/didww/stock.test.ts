import { describe, expect, it } from 'vitest';
import { listLocalStock, localStockById } from './stock';

describe('local DID stock', () => {
  it('hides numbers already taken and filters by area code', () => {
    const rows = listLocalStock({
      country: 'US',
      areaCode: '555',
      kind: 'local',
      taken: new Set(['+15551230002']),
    });
    expect(rows.some((row) => row.e164 === '+15551230002')).toBe(false);
    expect(rows.every((row) => row.areaCode === '555' && row.kind === 'local')).toBe(true);
  });

  it('looks up a stock row by the synthetic id', () => {
    expect(localStockById('dev:+18005551201')?.kind).toBe('toll_free');
  });
});
