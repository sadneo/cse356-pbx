/**
 * Local DID inventory used when DIDWW_API_KEY is unset. Numbers stay in the 555 exchange so
 * they cannot collide with real NANP assignments; the seed DID +15551230001 is omitted so SIPp
 * keeps using the demo pizza line.
 */
export interface StockDid {
  id: string;
  e164: string;
  kind: 'local' | 'toll_free';
  country: string;
  region: string;
  city: string;
  areaCode: string;
  skuId: string;
}

const LOCAL: StockDid[] = [
  stock('+15551230002', 'local', 'New York', 'New York', '555'),
  stock('+15551230003', 'local', 'New York', 'New York', '555'),
  stock('+15551234001', 'local', 'New Jersey', 'Hoboken', '555'),
  stock('+18005551201', 'toll_free', 'United States', 'Nationwide', '800'),
  stock('+18885551201', 'toll_free', 'United States', 'Nationwide', '888'),
];

function stock(
  e164: string,
  kind: StockDid['kind'],
  region: string,
  city: string,
  areaCode: string,
): StockDid {
  return {
    id: `dev:${e164}`,
    e164,
    kind,
    country: 'US',
    region,
    city,
    areaCode,
    skuId: kind === 'toll_free' ? 'dev-toll-free' : 'dev-local',
  };
}

export function listLocalStock(filter: {
  country?: string;
  areaCode?: string;
  kind?: 'local' | 'toll_free';
  taken: Set<string>;
}): StockDid[] {
  const country = (filter.country ?? 'US').toUpperCase();
  return LOCAL.filter((entry) => {
    if (filter.taken.has(entry.e164)) return false;
    if (country && entry.country !== country) return false;
    if (filter.kind && entry.kind !== filter.kind) return false;
    if (filter.areaCode && entry.areaCode !== filter.areaCode.replace(/\D/g, '')) return false;
    return true;
  });
}

export function localStockById(id: string): StockDid | undefined {
  return LOCAL.find((entry) => entry.id === id || entry.e164 === id);
}
