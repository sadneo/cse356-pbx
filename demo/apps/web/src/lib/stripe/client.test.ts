import { describe, expect, it, vi } from 'vitest';
import { StripeClient, type StripeRequestError, encodeStripeForm, stripeApiRoot } from './client';

describe('stripeApiRoot', () => {
  it('keeps a base that already ends in /v1', () => {
    expect(stripeApiRoot('https://pay.example.com/v1/')).toBe('https://pay.example.com/v1');
  });

  it('appends /v1 when only the origin is configured', () => {
    expect(stripeApiRoot('https://pay.example.com')).toBe('https://pay.example.com/v1');
  });
});

describe('encodeStripeForm', () => {
  it('nests metadata and arrays the way Stripe form bodies do', () => {
    const params = encodeStripeForm({
      email: 'a@b.c',
      metadata: { tenantId: 't1' },
      payment_method_types: ['card'],
    });
    expect(params.get('email')).toBe('a@b.c');
    expect(params.get('metadata[tenantId]')).toBe('t1');
    expect(params.get('payment_method_types[0]')).toBe('card');
  });
});

describe('StripeClient', () => {
  it('sends Bearer auth, form bodies, and Idempotency-Key', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: 'cus_1' }),
    });
    const client = new StripeClient({
      apiBase: 'https://pay.example.com/v1',
      secretKey: 'sk_test_x',
      fetch: fetchImpl as unknown as typeof fetch,
    });
    await client.request(
      'POST',
      '/customers',
      { email: 'a@b.c', metadata: { tenantId: 't' } },
      'customer:t',
    );
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://pay.example.com/v1/customers',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('metadata%5BtenantId%5D=t'),
      }),
    );
    const headers = fetchImpl.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer sk_test_x');
    expect(headers['Idempotency-Key']).toBe('customer:t');
  });

  it('maps Stripe error objects to StripeRequestError', async () => {
    const client = new StripeClient({
      apiBase: 'https://pay.example.com/v1',
      secretKey: 'sk_test_x',
      fetch: vi.fn().mockResolvedValue({
        ok: false,
        status: 402,
        json: async () => ({
          error: { message: 'Your card was declined.', code: 'card_declined' },
        }),
      }) as unknown as typeof fetch,
    });
    await expect(client.request('POST', '/payment_intents', { amount: 100 })).rejects.toMatchObject(
      {
        name: 'StripeRequestError',
        status: 402,
        code: 'card_declined',
        message: 'Your card was declined.',
      } satisfies Partial<StripeRequestError>,
    );
  });
});
