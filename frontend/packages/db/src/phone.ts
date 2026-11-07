/**
 * Normalizes a phone number to the canonical form stored in the database: "+" followed by
 * 7 to 15 digits. Spaces, dashes, dots and parentheses are ignored; anything else is rejected.
 *
 * Carriers deliver numbers with or without the leading "+" ("15551230001" vs "+15551230001"),
 * so every comparison goes through this function. Returns null for invalid input.
 */
export function toE164(input: string): string | null {
  const trimmed = input.trim();
  if (!/^\+?[0-9 ().-]+$/.test(trimmed)) return null;
  const digits = trimmed.replace(/[^0-9]/g, "");
  if (digits.length < 7 || digits.length > 15) return null;
  return `+${digits}`;
}

/**
 * How a user may dial an external number: E.164 (`+`), `011` + country code, NANP 10 digits,
 * or `1` + 10 digits. Extensions (2–6 digits) stay internal and are not rewritten.
 */
export function normalizeDialedNumber(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed.startsWith("+")) return toE164(trimmed);

  if (!/^[0-9 ().-]+$/.test(trimmed)) return null;
  const digits = trimmed.replace(/[^0-9]/g, "");

  if (digits.startsWith("011")) {
    const rest = digits.slice(3);
    if (rest.length < 7 || rest.length > 15) return null;
    return `+${rest}`;
  }
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return toE164(trimmed);
}

/**
 * True when the dialed string is an external PSTN destination, not an in-tenant extension.
 * 10-digit and 1+10 NANP forms, E.164, and 011 international prefix count; 101 does not.
 */
export function isExternalDial(input: string): boolean {
  const trimmed = input.trim();
  if (trimmed.startsWith("+")) return Boolean(toE164(trimmed));
  if (!/^[0-9 ().-]+$/.test(trimmed)) return false;
  const digits = trimmed.replace(/[^0-9]/g, "");
  if (digits.startsWith("011") && digits.length >= 10) return true;
  if (digits.length === 10) return true;
  if (digits.length === 11 && digits.startsWith("1")) return true;
  return false;
}

/**
 * NANP area codes that are not the United States (Canada and Caribbean). US territories
 * (PR 787/939, VI 340, GU 671, AS 684, MP 670) stay on the US vendor.
 */
const NON_US_NANP = new Set([
  204, 226, 236, 249, 250, 257, 263, 289, 306, 343, 354, 365, 367, 368, 382, 387, 403, 416, 418,
  428, 431, 437, 438, 450, 468, 474, 506, 514, 519, 548, 579, 581, 584, 587, 604, 613, 639, 647,
  672, 683, 705, 709, 742, 753, 778, 780, 782, 807, 819, 825, 867, 873, 879, 902, 905, 242, 246,
  264, 268, 284, 345, 441, 473, 649, 658, 664, 721, 758, 767, 784, 809, 829, 849, 868, 869, 876,
]);

export type PstnVendor = "us" | "intl";

/** US vendor for US NANP; everyone else, including other +1 countries, uses the international vendor. */
export function pstnVendorFor(e164: string): PstnVendor {
  if (!e164.startsWith("+1") || e164.length !== 12) return "intl";
  const npa = Number(e164.slice(2, 5));
  if (!Number.isInteger(npa) || NON_US_NANP.has(npa)) return "intl";
  return "us";
}
