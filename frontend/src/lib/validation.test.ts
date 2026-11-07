import { describe, expect, it } from 'vitest';
import {
  extensionNumberSchema,
  isValidTimezone,
  passwordSchema,
  phoneNumberSchema,
  sipDomainFor,
  slugify,
  timezoneSchema,
} from './validation';

describe('slugify', () => {
  it('produces url-safe lower-case slugs', () => {
    expect(slugify('Joe’s Pizza & Pasta!')).toBe('joe-s-pizza-pasta');
    expect(slugify('  Café  Müller ')).toBe('cafe-muller');
  });

  it('falls back to a default when nothing usable is left', () => {
    expect(slugify('!!')).toBe('business');
    // Two Hangul syllables (written as escapes so the source stays English-only).
    expect(slugify('\uD55C\uAE00')).toBe('business');
  });

  it('limits the length without leaving a trailing hyphen', () => {
    const slug = slugify('a'.repeat(29) + ' b ccc');
    expect(slug.length).toBeLessThanOrEqual(30);
    expect(slug.endsWith('-')).toBe(false);
  });
});

describe('sipDomainFor', () => {
  it('joins slug and suffix', () => {
    expect(sipDomainFor('demo-pizza', 'sip.pbx.local')).toBe('demo-pizza.sip.pbx.local');
  });
});

describe('field schemas', () => {
  it('normalizes phone numbers and rejects garbage', () => {
    expect(phoneNumberSchema.parse('+1 (555) 123-0001')).toBe('+15551230001');
    expect(phoneNumberSchema.safeParse('call me').success).toBe(false);
    expect(phoneNumberSchema.safeParse('123').success).toBe(false);
  });

  it('accepts short numeric extensions only', () => {
    expect(extensionNumberSchema.safeParse('101').success).toBe(true);
    expect(extensionNumberSchema.safeParse('1').success).toBe(false);
    expect(extensionNumberSchema.safeParse('10a').success).toBe(false);
    expect(extensionNumberSchema.safeParse('1234567').success).toBe(false);
  });

  it('checks time zones against the Intl database', () => {
    expect(isValidTimezone('America/New_York')).toBe(true);
    expect(isValidTimezone('Mars/Olympus')).toBe(false);
    expect(timezoneSchema.safeParse('Europe/Berlin').success).toBe(true);
    expect(timezoneSchema.safeParse('nope').success).toBe(false);
  });

  it('requires reasonably long passwords', () => {
    expect(passwordSchema.safeParse('short').success).toBe(false);
    expect(passwordSchema.safeParse('long enough password').success).toBe(true);
  });
});
