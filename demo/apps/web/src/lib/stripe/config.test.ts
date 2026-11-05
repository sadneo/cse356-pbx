import { describe, expect, it } from 'vitest';
import { deriveStripeJsUrl } from './config';

describe('deriveStripeJsUrl', () => {
  it('serves Stripe.js from /v3/ next to a /v1 API root', () => {
    expect(deriveStripeJsUrl('https://pay.example.com/v1')).toBe('https://pay.example.com/v3/');
  });

  it('appends /v3/ when the API base is only the origin', () => {
    expect(deriveStripeJsUrl('https://pay.example.com')).toBe('https://pay.example.com/v3/');
  });
});
