import { afterEach, describe, expect, it, vi } from 'vitest';

const REQUIRED = {
  DATABASE_URL: 'postgres://pbx:secret@127.0.0.1:55432/pbx',
  FREESWITCH_XML_CURL_SECRET: 'a-sixteen-char-secret',
  S3_ACCESS_KEY_ID: 'rustfspbx',
  S3_SECRET_ACCESS_KEY: 'another-secret-value',
  SESSION_SECRET: 'x'.repeat(32),
};

describe('getServerEnv', () => {
  afterEach(() => {
    // The module caches the parsed result; tests that change process.env must reload it.
    vi.resetModules();
  });

  it('starts without course-service keys', async () => {
    Object.assign(process.env, REQUIRED, {
      DIDWW_API_BASE: '',
      DIDWW_API_KEY: '',
      STRIPE_SECRET_KEY: '',
      PLATFORM_ADMIN_EMAILS: '',
    });
    const { getServerEnv } = await import('./env');
    const env = getServerEnv();
    expect(env.DIDWW_API_KEY).toBeUndefined();
    expect(env.STRIPE_API_BASE).toBeUndefined();
    expect(env.NEXT_PUBLIC_STRIPE_JS_URL).toBeUndefined();
    expect(env.DIDWW_INBOUND_SOURCE).toBe('130.245.136.142');
    expect(env.DIDWW_TRUNK_HOST).toBeUndefined();
    expect(env.DIDWW_TRUNK_PORT).toBe(5060);
    expect(env.PLATFORM_ADMIN_EMAILS).toEqual([]);
  });

  it('parses a list of platform operator emails', async () => {
    Object.assign(process.env, REQUIRED, {
      PLATFORM_ADMIN_EMAILS: 'Ops@Example.com, second@example.com',
    });
    const { getServerEnv } = await import('./env');
    expect(getServerEnv().PLATFORM_ADMIN_EMAILS).toEqual(['ops@example.com', 'second@example.com']);
  });

  it('recognizes platform operators by email', async () => {
    Object.assign(process.env, REQUIRED, {
      PLATFORM_ADMIN_EMAILS: 'Ops@Example.com',
    });
    const { isPlatformAdmin } = await import('./env');
    expect(isPlatformAdmin('ops@example.com')).toBe(true);
    expect(isPlatformAdmin(' Ops@Example.com ')).toBe(true);
    expect(isPlatformAdmin('other@example.com')).toBe(false);
  });
});
