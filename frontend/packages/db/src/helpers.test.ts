import { describe, expect, it } from 'vitest';
import { isExternalDial, normalizeDialedNumber, pstnVendorFor, toE164 } from './phone';
import {
  buildSipCredentialHashes,
  computeSipHa1,
  generateSipPassword,
  sipUsernameFor,
} from './sip-auth';

describe('computeSipHa1', () => {
  it('matches the RFC 2617 example vector', () => {
    // RFC 2617 section 3.5: Mufasa / testrealm@host.com / "Circle Of Life".
    expect(computeSipHa1('Mufasa', 'testrealm@host.com', 'Circle Of Life')).toBe(
      '939e7578ed9e3c518a452acee763bce9',
    );
  });

  it('produces both digest variants for an extension', () => {
    const hashes = buildSipCredentialHashes({
      username: '101',
      domain: 'demo-pizza.sip.pbx.local',
      password: 'secret',
    });
    expect(hashes.sipHa1).toMatch(/^[0-9a-f]{32}$/);
    expect(hashes.sipHa1b).toMatch(/^[0-9a-f]{32}$/);
    expect(hashes.sipHa1).not.toBe(hashes.sipHa1b);
  });

  it('generates distinct url-safe passwords', () => {
    const first = generateSipPassword();
    expect(first).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(generateSipPassword()).not.toBe(first);
  });

  it('builds a globally unique SIP username from the tenant slug', () => {
    expect(sipUsernameFor('demo-pizza', '101')).toBe('demo-pizza-101');
  });
});

describe('toE164', () => {
  it('normalizes formatting and the leading plus', () => {
    expect(toE164('+1 (555) 123-0001')).toBe('+15551230001');
    expect(toE164('15551230001')).toBe('+15551230001');
    expect(toE164('  +82.10.1234.5678 ')).toBe('+821012345678');
  });

  it('rejects invalid numbers', () => {
    expect(toE164('12')).toBeNull();
    expect(toE164('abc')).toBeNull();
    expect(toE164('+1234567890123456')).toBeNull();
    expect(toE164('555-1234; DROP TABLE')).toBeNull();
  });
});

describe('normalizeDialedNumber', () => {
  it('accepts 10 digits, 1+10, E.164 and 011 as the same US number', () => {
    expect(normalizeDialedNumber('2015550101')).toBe('+12015550101');
    expect(normalizeDialedNumber('1 201 555 0101')).toBe('+12015550101');
    expect(normalizeDialedNumber('+1 201 555 0101')).toBe('+12015550101');
    expect(normalizeDialedNumber('01112015550101')).toBe('+12015550101');
  });

  it('keeps a non-US E.164 and an 011 international dial', () => {
    expect(normalizeDialedNumber('+44 20 7183 8750')).toBe('+442071838750');
    expect(normalizeDialedNumber('011442071838750')).toBe('+442071838750');
  });
});

describe('isExternalDial', () => {
  it('treats NANP and E.164 as external and extensions as internal', () => {
    expect(isExternalDial('2015550101')).toBe(true);
    expect(isExternalDial('+442071838750')).toBe(true);
    expect(isExternalDial('101')).toBe(false);
    expect(isExternalDial('*98')).toBe(false);
  });
});

describe('pstnVendorFor', () => {
  it('sends US NANP to the US vendor and other +1 / E.164 to international', () => {
    expect(pstnVendorFor('+12015550101')).toBe('us');
    expect(pstnVendorFor('+13405550101')).toBe('us');
    expect(pstnVendorFor('+14165550101')).toBe('intl');
    expect(pstnVendorFor('+442071838750')).toBe('intl');
  });
});
