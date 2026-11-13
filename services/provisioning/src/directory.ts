import { and, eq, gt, isNull, ne, or } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { numbers, type Database } from "./schema.ts";

const fields = {
  numberId: numbers.id,
  businessId: numbers.businessId,
  number: numbers.e164,
  status: numbers.status,
};

export function numberDirectoryService(db: Database) {
  return {
    ownedNumber: async (businessId: string, numberId: string) => {
      const [row] = await db
        .select(fields)
        .from(numbers)
        .where(
          and(
            eq(numbers.id, numberId),
            eq(numbers.businessId, businessId),
            ne(numbers.status, "released"),
          ),
        );
      if (!row) throw new ORPCError("NOT_FOUND", { message: "Phone number not found" });
      return row;
    },
    lookupNumber: async (number: string) => {
      const [row] = await db
        .select(fields)
        .from(numbers)
        .where(
          and(
            eq(numbers.e164, number),
            ne(numbers.status, "released"),
            or(isNull(numbers.releaseAt), gt(numbers.releaseAt, new Date())),
          ),
        );
      return row ?? null;
    },
  };
}
