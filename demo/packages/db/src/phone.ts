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
  const digits = trimmed.replace(/[^0-9]/g, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return `+${digits}`;
}
