import {
  DidwwRequestError,
  type JsonApiDocument,
  type JsonApiResource,
  includedOfType,
} from './client';
import { didwwTrunkTarget, getDidwwClient } from './config';

const TRUNK_NAME = 'pbx-inbound';

export interface AvailableDid {
  id: string;
  e164: string;
  kind: 'local' | 'toll_free';
  country: string;
  region: string;
  city: string;
  areaCode: string;
  skuId: string;
}

function e164FromDigits(number: string): string {
  const digits = number.replace(/\D/g, '');
  return digits.startsWith('+') ? number : `+${digits}`;
}

function kindFromGroup(group: JsonApiResource | undefined): 'local' | 'toll_free' {
  const prefix = String(group?.attributes?.prefix ?? '');
  const name =
    `${group?.attributes?.area_name ?? ''} ${group?.attributes?.features ?? ''}`.toLowerCase();
  if (name.includes('toll') || prefix.startsWith('8')) return 'toll_free';
  return 'local';
}

function firstSkuId(document: JsonApiDocument, group: JsonApiResource | undefined): string {
  const rel = group?.relationships?.stock_keeping_units?.data;
  const ids = Array.isArray(rel) ? rel : rel ? [rel] : [];
  const sku = ids
    .map((entry) => includedOfType(document, 'stock_keeping_units', entry.id))
    .find(Boolean);
  return sku?.id ?? ids[0]?.id ?? '';
}

async function countryIdForIso(iso: string): Promise<string | undefined> {
  const client = getDidwwClient();
  if (!client) return undefined;
  const document = await client.request(
    'GET',
    `/countries?filter[iso]=${encodeURIComponent(iso.toUpperCase())}`,
  );
  const rows = Array.isArray(document.data) ? document.data : document.data ? [document.data] : [];
  return rows[0]?.id;
}

export async function searchDidww(filter: {
  country?: string;
  areaCode?: string;
  kind?: 'local' | 'toll_free';
}): Promise<AvailableDid[]> {
  const client = getDidwwClient();
  if (!client) return [];

  const params = new URLSearchParams();
  params.set(
    'include',
    'did_group,did_group.stock_keeping_units,did_group.country,did_group.city,did_group.region',
  );
  if (filter.country) {
    const countryId = await countryIdForIso(filter.country);
    if (countryId) params.set('filter[country.id]', countryId);
  }
  if (filter.areaCode) params.set('filter[number_contains]', filter.areaCode.replace(/\D/g, ''));
  if (filter.kind === 'toll_free') params.set('filter[did_group.features]', 'voice_in');

  const document = await client.request('GET', `/available_dids?${params.toString()}`);
  const rows = Array.isArray(document.data) ? document.data : document.data ? [document.data] : [];
  const mapped: AvailableDid[] = [];
  for (const row of rows) {
    const groupId = !Array.isArray(row.relationships?.did_group?.data)
      ? row.relationships?.did_group?.data?.id
      : undefined;
    const group = includedOfType(document, 'did_groups', groupId);
    const country = includedOfType(
      document,
      'countries',
      !Array.isArray(group?.relationships?.country?.data)
        ? group?.relationships?.country?.data?.id
        : undefined,
    );
    const city = includedOfType(
      document,
      'cities',
      !Array.isArray(group?.relationships?.city?.data)
        ? group?.relationships?.city?.data?.id
        : undefined,
    );
    const region = includedOfType(
      document,
      'regions',
      !Array.isArray(group?.relationships?.region?.data)
        ? group?.relationships?.region?.data?.id
        : undefined,
    );
    const number = String(row.attributes?.number ?? '');
    if (!number) continue;
    const e164 = e164FromDigits(number);
    const kind = kindFromGroup(group);
    if (filter.kind && kind !== filter.kind) continue;
    mapped.push({
      id: row.id,
      e164,
      kind,
      country: String(country?.attributes?.iso ?? filter.country ?? 'US'),
      region: String(region?.attributes?.name ?? group?.attributes?.area_name ?? ''),
      city: String(city?.attributes?.name ?? ''),
      areaCode: e164.replace(/\D/g, '').slice(1, 4),
      skuId: firstSkuId(document, group),
    });
    if (mapped.length >= 20) break;
  }
  return mapped;
}

async function findOrCreateTrunk(): Promise<string> {
  const client = getDidwwClient();
  if (!client) throw new DidwwRequestError(400, 'DIDWW is not configured');
  const listed = await client.request('GET', '/voice_in_trunks');
  const trunks = Array.isArray(listed.data) ? listed.data : listed.data ? [listed.data] : [];
  const existing = trunks.find((row) => row.attributes?.name === TRUNK_NAME);
  if (existing) return existing.id;

  const target = didwwTrunkTarget();
  if (!target) {
    throw new DidwwRequestError(
      400,
      'Set DIDWW_TRUNK_HOST so inbound INVITEs from the provider reach this SIP edge.',
    );
  }

  const created = await client.request('POST', '/voice_in_trunks', {
    data: {
      type: 'voice_in_trunks',
      attributes: {
        name: TRUNK_NAME,
        priority: 100,
        weight: 100,
        cli_format: 'E164',
        configuration: {
          type: 'sip_configurations',
          attributes: {
            username: '+{DID}',
            host: target.host,
            port: target.port,
            auth_enabled: false,
          },
        },
      },
    },
  });
  const data = created.data;
  if (!data || Array.isArray(data))
    throw new DidwwRequestError(502, 'DIDWW did not return a trunk.');
  return data.id;
}

export async function buyDidwwNumber(input: {
  availableDidId: string;
  skuId: string;
}): Promise<{ didId: string; orderId: string; e164: string; expiresAt: Date | null }> {
  const client = getDidwwClient();
  if (!client) throw new DidwwRequestError(400, 'DIDWW is not configured');

  const order = await client.request('POST', '/orders?include=dids', {
    data: {
      type: 'orders',
      attributes: {
        allow_back_ordering: false,
        items: [
          {
            type: 'did_order_items',
            attributes: {
              sku_id: input.skuId,
              available_did_id: input.availableDidId,
              billing_cycles_count: 0,
            },
          },
        ],
      },
    },
  });

  const orderData = order.data;
  if (!orderData || Array.isArray(orderData)) {
    throw new DidwwRequestError(502, 'DIDWW did not return an order.');
  }

  let did = Array.isArray(order.included)
    ? order.included.find((entry) => entry.type === 'dids')
    : undefined;
  if (!did) {
    const fetched = await client.request('GET', `/orders/${orderData.id}?include=dids`);
    did = fetched.included?.find((entry) => entry.type === 'dids');
  }
  if (!did) throw new DidwwRequestError(502, 'DIDWW order did not include a DID.');

  const trunkId = await findOrCreateTrunk();
  await client.request('PATCH', `/dids/${did.id}`, {
    data: {
      type: 'dids',
      id: did.id,
      relationships: {
        voice_in_trunk: { data: { type: 'voice_in_trunks', id: trunkId } },
      },
    },
  });

  const number = String(did.attributes?.number ?? '');
  const expires = did.attributes?.expires_at ? new Date(String(did.attributes.expires_at)) : null;
  return {
    didId: did.id,
    orderId: orderData.id,
    e164: e164FromDigits(number),
    expiresAt: expires && !Number.isNaN(expires.getTime()) ? expires : null,
  };
}

export async function terminateDidwwNumber(didId: string): Promise<void> {
  const client = getDidwwClient();
  if (!client) return;
  await client.request('PATCH', `/dids/${didId}`, {
    data: { type: 'dids', id: didId, attributes: { terminated: true } },
  });
}
