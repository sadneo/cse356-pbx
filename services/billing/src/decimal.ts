import Big from "big.js";

// big.js rather than decimal.js (same author) because:
// - Strict mode makes big.js throw on JavaScript number inputs, so a float can never slip into
//   money arithmetic: rates and amounts enter as decimal strings, durations as integer strings.
//   decimal.js has no equivalent and silently accepts numbers such as 0.1.
// - Division precision is set in decimal places (DP), which matches how money is rounded;
//   decimal.js uses significant digits.
// - Billing only needs arithmetic, comparison and rounding, not decimal.js's extra math.
// Overcharging a course customer is disputed and costs the excess plus a $15 fee.
export const Decimal = Big();
Decimal.strict = true;
Decimal.DP = 20;
Decimal.RM = Decimal.roundHalfUp;

export type Decimal = Big.Big;

/** Exact nonnegative decimal string, as stored in SQL numeric and sent over the API. */
export const decimalString = /^\d+(\.\d+)?$/;
