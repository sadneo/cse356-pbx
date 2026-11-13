/** Formats an exact cent amount string such as "1999" or "50.1" as dollars without floating point. */
export function usd(cents: string): string {
  const negative = cents.startsWith("-");
  const [whole = "0", fraction = ""] = (negative ? cents.slice(1) : cents).split(".");
  const digits = whole.padStart(3, "0");
  const dollars = digits.slice(0, -2).replace(/^0+(?=\d)/, "");
  const subunits = (digits.slice(-2) + fraction).replace(/0+$/, "").padEnd(2, "0");
  return `${negative ? "-" : ""}$${dollars}.${subunits}`;
}

export const dateTime = (iso: string) => new Date(iso).toLocaleString("en-US");
export const date = (iso: string) => new Date(iso).toLocaleDateString("en-US");
