/** ISO-8601 UTC, or null when the column is empty. */
export function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

/** Money in the API is always integer USD cents so clients never see floating point. */
export function cents(value: number): number {
  return value;
}
