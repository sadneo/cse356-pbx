import type { PriceList, SaleWindows } from "@pbx/contracts/api";

/** The price list with a free sale, nightly 02:30-08:00 New York time unless `windows` is given. */
export const withSale = (
  prices: PriceList,
  windows: SaleWindows = [{ days: [1, 2, 3, 4, 5, 6, 7], start: "02:30", end: "08:00" }],
): PriceList => ({ ...prices, flashSale: { enabled: true, multiplier: "0", windows } });
