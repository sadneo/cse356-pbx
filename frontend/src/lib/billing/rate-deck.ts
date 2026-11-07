import { intlCustomerRateCents } from "@pbx/billing";
import { eq, getDatabase, pstnRates } from "@pbx/db";
import { getServerEnv } from "@/lib/env";

export type PstnVendor = "us" | "intl";

export interface ParsedPrefixRate {
  prefix: string;
  ratePerMinute: string;
}

export interface DestinationRate {
  prefix: string;
  kind: PstnVendor;
  centsPerMinute: number;
}

const FETCH_TIMEOUT_MS = 10_000;
const SYNC_TTL_MS = 15 * 60 * 1000;

let lastSyncAt = 0;

/** Test hook: the in-process TTL must not leak across Vitest cases. */
export function resetRateDeckSyncCache(): void {
  lastSyncAt = 0;
}

/**
 * Course Services CSVs are "prefix, destination, price per minute". Destination is a label
 * only; rating uses the longest matching prefix of the dialed E.164 digits.
 */
export function parseRateDeckCsv(text: string): ParsedPrefixRate[] {
  const body = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const lines = body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  if (lines.length === 0) return [];

  const first = splitCsvLine(lines[0] ?? "");
  const header = first.map((cell) => cell.toLowerCase().replace(/[^a-z0-9]+/g, ""));
  const hasHeader = header.some((cell) => cell === "prefix" || cell.includes("prefix"));
  const prefixIndex = hasHeader ? indexOfHeader(header, ["prefix", "destprefix"]) : 0;
  const rateIndex = hasHeader
    ? indexOfHeader(header, ["priceperminute", "rateperminute", "price", "rate"])
    : Math.max(first.length - 1, 1);
  if (prefixIndex < 0 || rateIndex < 0) return [];

  const dataLines = hasHeader ? lines.slice(1) : lines;
  const byPrefix = new Map<string, string>();
  for (const line of dataLines) {
    const cells = splitCsvLine(line);
    const prefix = normalizePrefix(cells[prefixIndex] ?? "");
    if (prefix === null) continue;
    const rate = parseUsdRate(cells[rateIndex] ?? "");
    if (rate === null) continue;
    byPrefix.set(prefix, rate);
  }
  return [...byPrefix.entries()].map(([prefix, ratePerMinute]) => ({ prefix, ratePerMinute }));
}

/** Customer prices shown in GET /prices: US overage is flat; international is 6× vendor, min 6¢. */
export function customerDestinationRates(
  rows: { vendor: PstnVendor; prefix: string; ratePerMinute: number }[],
  usOveragePerMinuteCents: number,
): DestinationRate[] {
  const result: DestinationRate[] = rows.map((row) => ({
    prefix: row.prefix,
    kind: row.vendor,
    centsPerMinute:
      row.vendor === "us" ? usOveragePerMinuteCents : intlCustomerRateCents(row.ratePerMinute),
  }));
  if (!result.some((row) => row.kind === "us")) {
    result.push({ prefix: "1", kind: "us", centsPerMinute: usOveragePerMinuteCents });
  }
  result.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "us" ? -1 : 1;
    if (b.prefix.length !== a.prefix.length) return b.prefix.length - a.prefix.length;
    return a.prefix.localeCompare(b.prefix);
  });
  return result;
}

/**
 * Pulls US and international decks from Course Services URLs when they are set. Empty env
 * (local SIPp) keeps the seeded rows. A failed fetch never deletes the last good deck.
 */
export async function syncPstnRateDecks(options: { force?: boolean } = {}): Promise<{
  us: number;
  intl: number;
}> {
  const now = Date.now();
  if (!options.force && lastSyncAt > 0 && now - lastSyncAt < SYNC_TTL_MS) {
    return { us: 0, intl: 0 };
  }
  lastSyncAt = now;
  const env = getServerEnv();
  const us = await syncOneVendor("us", env.PSTN_US_RATES_URL);
  const intl = await syncOneVendor("intl", env.PSTN_INTL_RATES_URL);
  return { us, intl };
}

async function syncOneVendor(vendor: PstnVendor, url: string | undefined): Promise<number> {
  if (!url) return 0;
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { Accept: "text/csv, text/plain, */*" },
    });
    if (!response.ok) {
      console.error(`[pstn-rates] ${vendor} deck HTTP ${response.status}`);
      return 0;
    }
    const rows = parseRateDeckCsv(await response.text());
    if (rows.length === 0) {
      console.error(`[pstn-rates] ${vendor} deck parsed to zero rows; keeping the cached table`);
      return 0;
    }
    const db = getDatabase();
    await db.transaction(async (tx) => {
      await tx.delete(pstnRates).where(eq(pstnRates.vendor, vendor));
      await tx.insert(pstnRates).values(
        rows.map((row) => ({
          vendor,
          prefix: row.prefix,
          ratePerMinute: row.ratePerMinute,
          fetchedAt: new Date(),
        })),
      );
    });
    return rows.length;
  } catch (error) {
    console.error(`[pstn-rates] ${vendor} deck fetch failed`, error);
    return 0;
  }
}

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function indexOfHeader(header: string[], names: string[]): number {
  for (const name of names) {
    const index = header.indexOf(name);
    if (index >= 0) return index;
  }
  return -1;
}

/** Digits only; empty string is the international catch-all. Null means skip the row. */
function normalizePrefix(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "+" || trimmed === "*") return "";
  const digits = trimmed.replace(/^\+/, "").replace(/\D/g, "");
  if (digits.length > 15) return null;
  if (digits.length === 0 && trimmed.replace(/^\+/, "") !== "") return null;
  return digits;
}

function parseUsdRate(raw: string): string | null {
  const value = Number.parseFloat(raw.replace(/[^0-9.+-]/g, ""));
  if (!Number.isFinite(value) || value < 0 || value >= 100) return null;
  return value.toFixed(6);
}
