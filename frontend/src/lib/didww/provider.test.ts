import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DidwwClient } from './client';

const { fetchImpl } = vi.hoisted(() => ({ fetchImpl: vi.fn() }));

vi.mock('./config', () => ({
  getDidwwClient: () =>
    new DidwwClient({
      apiBase: 'https://api.didww.com/v3',
      apiKey: 'secret',
      fetch: fetchImpl as unknown as typeof fetch,
    }),
  didwwTrunkTarget: () => ({ host: 'sip.example.com', port: 5060 }),
}));

import { buyDidwwNumber, searchDidww, terminateDidwwNumber } from './provider';

function jsonOk(body: unknown) {
  return { ok: true, status: 200, json: async () => body };
}

describe('searchDidww', () => {
  beforeEach(() => {
    fetchImpl.mockReset();
  });

  it('resolves ISO country to country.id and maps included group metadata', async () => {
    fetchImpl.mockImplementation(async (url: string) => {
      if (String(url).includes('/countries?')) {
        return jsonOk({
          data: [{ id: 'country-us', type: 'countries', attributes: { iso: 'US' } }],
        });
      }
      return jsonOk({
        data: [
          {
            id: 'avail-1',
            type: 'available_dids',
            attributes: { number: '12015550101' },
            relationships: { did_group: { data: { id: 'grp-1', type: 'did_groups' } } },
          },
        ],
        included: [
          {
            id: 'grp-1',
            type: 'did_groups',
            attributes: { prefix: '201', area_name: 'New Jersey' },
            relationships: {
              stock_keeping_units: { data: [{ id: 'sku-1', type: 'stock_keeping_units' }] },
              country: { data: { id: 'country-us', type: 'countries' } },
              city: { data: { id: 'city-1', type: 'cities' } },
              region: { data: { id: 'region-1', type: 'regions' } },
            },
          },
          { id: 'sku-1', type: 'stock_keeping_units', attributes: {} },
          { id: 'country-us', type: 'countries', attributes: { iso: 'US' } },
          { id: 'city-1', type: 'cities', attributes: { name: 'Hoboken' } },
          { id: 'region-1', type: 'regions', attributes: { name: 'New Jersey' } },
        ],
      });
    });

    const rows = await searchDidww({ country: 'US', areaCode: '201' });
    expect(rows).toEqual([
      {
        id: 'avail-1',
        e164: '+12015550101',
        kind: 'local',
        country: 'US',
        region: 'New Jersey',
        city: 'Hoboken',
        areaCode: '201',
        skuId: 'sku-1',
      },
    ]);
    expect(String(fetchImpl.mock.calls[1]?.[0])).toContain('filter%5Bcountry.id%5D=country-us');
    expect(String(fetchImpl.mock.calls[1]?.[0])).toContain('filter%5Bnumber_contains%5D=201');
  });
});

describe('buyDidwwNumber', () => {
  beforeEach(() => {
    fetchImpl.mockReset();
  });

  it('orders the DID, reuses the inbound trunk, and attaches it', async () => {
    fetchImpl.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      if (method === 'POST' && target.includes('/orders')) {
        return jsonOk({
          data: { id: 'order-1', type: 'orders' },
          included: [
            {
              id: 'did-1',
              type: 'dids',
              attributes: { number: '12015550101', expires_at: '2026-11-11' },
            },
          ],
        });
      }
      if (method === 'GET' && target.endsWith('/voice_in_trunks')) {
        return jsonOk({
          data: [{ id: 'trunk-1', type: 'voice_in_trunks', attributes: { name: 'pbx-inbound' } }],
        });
      }
      if (method === 'PATCH' && target.includes('/dids/did-1')) {
        return jsonOk({ data: { id: 'did-1', type: 'dids' } });
      }
      throw new Error(`unexpected ${method} ${target}`);
    });

    await expect(
      buyDidwwNumber({ availableDidId: 'avail-1', skuId: 'sku-1' }),
    ).resolves.toMatchObject({
      didId: 'did-1',
      orderId: 'order-1',
      e164: '+12015550101',
    });

    const patch = fetchImpl.mock.calls.find(
      (call) => String(call[0]).includes('/dids/did-1') && call[1]?.method === 'PATCH',
    );
    expect(JSON.parse(String(patch?.[1]?.body))).toMatchObject({
      data: {
        type: 'dids',
        relationships: { voice_in_trunk: { data: { id: 'trunk-1' } } },
      },
    });
  });
});

describe('terminateDidwwNumber', () => {
  beforeEach(() => {
    fetchImpl.mockReset();
  });

  it('sets terminated true so the provider drops the DID at cycle end', async () => {
    fetchImpl.mockResolvedValue(jsonOk({ data: { id: 'did-1', type: 'dids' } }));
    await terminateDidwwNumber('did-1');
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({
      data: { attributes: { terminated: true } },
    });
  });
});
