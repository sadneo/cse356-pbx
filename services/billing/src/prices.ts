import { desc, eq, lte, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import type { PriceList, SaleWindows } from "@pbx/contracts/api";
import { ourCosts, priceListProblems } from "./catalog.ts";
import { priceLists, type Database, type Transaction } from "./schema.ts";
import { flashSale, salePrices } from "./flash-sale.ts";

type Reader = Database | Transaction;
type Row = typeof priceLists.$inferSelect;

function found(row: Row | undefined): Row {
  if (!row) throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "No price list is stored" });
  return row;
}

/** The live price list. */
export async function currentPrices(db: Reader, at = new Date()) {
  const [row] = await db.select().from(priceLists).orderBy(desc(priceLists.version)).limit(1);
  return effective(found(row), at);
}

/** The price list that was live at `at`. */
export async function pricesAt(db: Reader, at: Date) {
  const [row] = await db
    .select()
    .from(priceLists)
    .where(lte(priceLists.createdAt, at))
    .orderBy(desc(priceLists.version))
    .limit(1);
  return effective(found(row), at);
}

export async function pricesByVersion(db: Reader, version: number): Promise<Row> {
  const [row] = await db.select().from(priceLists).where(eq(priceLists.version, version));
  return found(row);
}

function effective(row: Row, at: Date) {
  const sale = flashSale(row.flashSaleEnabled, at, row.flashSaleWindows);
  return {
    ...row,
    regularPrices: row.prices,
    prices: sale.active ? salePrices(row.prices) : row.prices,
    flashSale: sale,
  };
}

export const priceListView = (row: ReturnType<typeof effective>) => ({
  version: row.version,
  updatedAt: row.createdAt.toISOString(),
  prices: row.regularPrices,
  effectivePrices: row.prices,
  flashSale: row.flashSale,
  costs: ourCosts(),
});

/** Saves `prices` as the next version; a concurrent save of the same version fails on its key. */
export async function savePrices(
  db: Database,
  expectedVersion: number,
  prices: PriceList,
  createdBy: string,
  flashSaleEnabled?: boolean,
  flashSaleWindows?: SaleWindows,
) {
  const problems = priceListProblems(prices);
  if (problems.length) throw new ORPCError("BAD_REQUEST", { message: problems.join("; ") });
  return db.transaction(async (tx) => {
    const live = await currentPrices(tx);
    if (live.version !== expectedVersion)
      throw new ORPCError("CONFLICT", {
        message: "Prices changed since they were loaded; reload and try again",
      });
    // Accounts' remaining credit has no postpaid equivalent to go back to.
    if (live.prices.prepaid && !prices.prepaid)
      throw new ORPCError("BAD_REQUEST", {
        message: "Prepaid usage cannot be switched back to invoiced usage",
      });
    // Commit-adjacent time keeps created_at in version order for pricesAt.
    const [row] = await tx
      .insert(priceLists)
      .values({
        version: expectedVersion + 1,
        createdAt: sql`clock_timestamp()`,
        createdBy,
        prices,
        flashSaleEnabled: flashSaleEnabled ?? live.flashSaleEnabled,
        flashSaleWindows: flashSaleWindows ?? live.flashSaleWindows,
      })
      .returning();
    return effective(found(row), new Date());
  });
}
