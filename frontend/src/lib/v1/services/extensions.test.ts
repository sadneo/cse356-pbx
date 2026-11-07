import { describe, expect, it } from 'vitest';
import { updateExtensionSchema } from './extensions';

describe('updateExtensionSchema', () => {
  it('normalizes simultaneous-ring numbers to E.164', () => {
    expect(updateExtensionSchema.parse({ ringNumbers: ['+1 555 123 0099'] })).toEqual({
      ringNumbers: ['+15551230099'],
    });
  });

  it('rejects more than eight simultaneous-ring numbers', () => {
    const numbers = Array.from({ length: 9 }, (_, index) => `+1555123000${index}`);
    expect(updateExtensionSchema.safeParse({ ringNumbers: numbers }).success).toBe(false);
  });
});
