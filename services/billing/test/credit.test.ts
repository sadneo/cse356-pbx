import { expect, test } from "vitest";
import { topUpCents } from "../src/credit.ts";

test.each([
  [0, "2499"],
  [1, "2499"],
  [10, "2499"],
  [11, "4999"],
  [25, "7498"],
])("an account with %s extensions tops up %s cents", (extensions, cents) => {
  // 24.995 per 10 extensions: fractional cents favor the customer.
  expect(topUpCents({ topUpPer10Extensions: "24.995", topUpBelow: "5" }, extensions)).toBe(cents);
});
