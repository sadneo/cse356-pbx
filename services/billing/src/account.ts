import { ORPCError } from "@orpc/server";
import { z } from "zod";
import type { accounts } from "./schema.ts";

type Account = typeof accounts.$inferSelect;
export const coverageInvoiceStatuses = ["paid", "deferred", "carried_forward"] as const;
export const coveredBy = (status: string) =>
  coverageInvoiceStatuses.some((value) => value === status);

const settled = z.object({
  status: z.enum(["active", "past_due"]),
  gatewayCustomerId: z.string().min(1),
  setupIntentId: z.string().min(1),
  paymentMethodId: z.string().min(1),
  signedUpAt: z.date(),
});

export function settledAccount(account: Account) {
  if (account.status === "pending")
    throw new ORPCError("PAYMENT_REQUIRED", {
      status: 402,
      message: "Complete the first payment before purchasing",
    });
  const result = settled.safeParse(account);
  if (!result.success)
    throw new ORPCError("INTERNAL_SERVER_ERROR", {
      message: "Billing account state is incomplete",
    });
  return { ...account, ...result.data };
}
