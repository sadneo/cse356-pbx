import { describe, expect, it, vi } from 'vitest';
import { DidwwClient, type DidwwRequestError, didwwApiRoot } from './client';

describe('didwwApiRoot', () => {
  it('keeps a base that already ends in /v3', () => {
    expect(didwwApiRoot('https://api.didww.com/v3/')).toBe('https://api.didww.com/v3');
  });

  it('appends /v3 when only the origin is configured', () => {
    expect(didwwApiRoot('https://api.didww.com')).toBe('https://api.didww.com/v3');
  });
});

describe('DidwwClient', () => {
  it('sends Api-Key and JSON:API content types', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: [] }),
    });
    const client = new DidwwClient({
      apiBase: 'https://api.didww.com/v3',
      apiKey: 'secret',
      fetch: fetchImpl as unknown as typeof fetch,
    });
    await client.request('GET', '/available_dids?filter[country.id]=US');
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.didww.com/v3/available_dids?filter[country.id]=US',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          'Api-Key': 'secret',
          Accept: 'application/vnd.api+json',
        }),
      }),
    );
  });

  it('maps JSON:API errors', async () => {
    const client = new DidwwClient({
      apiBase: 'https://api.didww.com/v3',
      apiKey: 'secret',
      fetch: vi.fn().mockResolvedValue({
        ok: false,
        status: 422,
        json: async () => ({ errors: [{ detail: 'Insufficient balance' }] }),
      }) as unknown as typeof fetch,
    });
    await expect(client.request('POST', '/orders', {})).rejects.toMatchObject({
      name: 'DidwwRequestError',
      status: 422,
      message: 'Insufficient balance',
    } satisfies Partial<DidwwRequestError>);
  });
});
