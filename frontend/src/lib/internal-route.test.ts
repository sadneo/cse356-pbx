import { describe, expect, it } from 'vitest';
import { readMultipartForm } from './internal-route';

describe('readMultipartForm', () => {
  it('returns 400 when the body is not a multipart form', async () => {
    const result = await readMultipartForm(
      new Request('http://localhost/upload', { method: 'POST' }),
    );
    expect(result).toBeInstanceOf(Response);
    if (!(result instanceof Response)) return;
    expect(result.status).toBe(400);
    expect(await result.json()).toEqual({ error: 'Expected a multipart form upload.' });
  });

  it('returns the form when the body is multipart', async () => {
    const body = new FormData();
    body.set('tenantId', '11111111-1111-4111-8111-111111111111');
    const result = await readMultipartForm(
      new Request('http://localhost/upload', { method: 'POST', body }),
    );
    expect(result).toBeInstanceOf(FormData);
    if (!(result instanceof FormData)) return;
    expect(result.get('tenantId')).toBe('11111111-1111-4111-8111-111111111111');
  });
});
