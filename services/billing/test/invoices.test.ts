import { expect, test } from "vitest";
import { invoiceTotal } from "../src/invoices.ts";

test("invoice totals retain fractional cents and round only the aggregate down", () => {
  expect(invoiceTotal(["49.9", "0.2"])).toEqual({ exactAmountCents: "50.1", amountCents: "50" });
  expect(invoiceTotal(["0.6", "0.6"])).toEqual({ exactAmountCents: "1.2", amountCents: "1" });
});

test("invoice totals respect the gateway's integer-cent amount limit", () => {
  expect(invoiceTotal(["99999999"])).toEqual({
    exactAmountCents: "99999999",
    amountCents: "99999999",
  });
  expect(() => invoiceTotal(["99999999", "1"])).toThrow("payment limits");
});
