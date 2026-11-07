import { describe, expect, it } from 'vitest';
import { createNumberSchema, searchNumbersSchema } from './numbers';

describe('searchNumbersSchema', () => {
  it('defaults the country to US', () => {
    expect(searchNumbersSchema.parse({})).toMatchObject({ country: 'US' });
  });

  it('rejects an unknown kind instead of treating it as unset', () => {
    expect(searchNumbersSchema.safeParse({ kind: 'nope' }).success).toBe(false);
  });
});

describe('createNumberSchema', () => {
  it('accepts a search result id without a raw e164', () => {
    expect(
      createNumberSchema.parse({ availableDidId: 'dev:+15551230002', skuId: 'dev-local' }),
    ).toMatchObject({ availableDidId: 'dev:+15551230002', kind: 'local' });
  });

  it('rejects a body that has neither e164 nor availableDidId', () => {
    expect(createNumberSchema.safeParse({ label: 'Main' }).success).toBe(false);
  });
});
