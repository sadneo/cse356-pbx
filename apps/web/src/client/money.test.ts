import { expect, test } from "vitest";
import { usd } from "./money.ts";

test.each([
  ["0", "$0.00"],
  ["5", "$0.05"],
  ["50", "$0.50"],
  ["1999", "$19.99"],
  ["100000", "$1000.00"],
  ["50.1", "$0.501"],
  ["12.345", "$0.12345"],
  ["120.5", "$1.205"],
  ["-30", "-$0.30"],
])("usd(%s) is %s", (cents, expected) => {
  expect(usd(cents)).toBe(expected);
});
