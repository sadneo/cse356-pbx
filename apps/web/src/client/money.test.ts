import { fc, test } from "@fast-check/vitest";
import { expect } from "vitest";
import { usd } from "./money.ts";

const cents = fc
  .record({
    negative: fc.boolean(),
    whole: fc.bigInt({ min: 0n, max: 10n ** 12n }),
    fraction: fc.stringMatching(/^\d{0,6}$/),
  })
  .filter(({ negative, whole, fraction }) => !negative || whole > 0n || /[1-9]/.test(fraction));

test.prop([cents])(
  "usd shows the exact amount as dollars with at least two decimals and no trailing zeros past them",
  ({ negative, whole, fraction }) => {
    const input = `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
    const [, sign, dollars = "", decimals = ""] =
      /^(-?)\$(0|[1-9]\d*)\.(\d{2}(?:\d*[1-9])?)$/.exec(usd(input)) ?? [];
    expect(sign).toBe(negative ? "-" : "");
    // Dollars with two more decimals are cents; compare both scaled to the same integer.
    const scale = Math.max(fraction.length, decimals.length - 2);
    expect(BigInt(dollars + decimals.padEnd(scale + 2, "0"))).toBe(
      BigInt(whole.toString() + fraction.padEnd(scale, "0")),
    );
  },
);
