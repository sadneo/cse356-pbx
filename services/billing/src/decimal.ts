import Big from "big.js";

export const Decimal = Big();
Decimal.strict = true;
Decimal.DP = 20;
Decimal.RM = Decimal.roundDown;

export type Decimal = Big.Big;
