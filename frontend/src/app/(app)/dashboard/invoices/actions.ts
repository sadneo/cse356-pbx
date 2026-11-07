"use server";

import { revalidatePath } from "next/cache";
import { type ActionState, fail, succeed } from "@/lib/action-state";
import { runManagerAction } from "@/lib/actions";
import { formString, uuidSchema } from "@/lib/validation";
import { ServiceError } from "@/lib/v1/errors";
import { payInvoice } from "@/lib/v1/services/billing";

export async function payInvoiceAction(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  return runManagerAction(async ({ tenant }) => {
    const id = uuidSchema.safeParse(formString(formData, "id"));
    if (!id.success) return fail("Unknown invoice.");
    try {
      await payInvoice(tenant.id, id.data);
      revalidatePath("/dashboard/invoices");
      return succeed("Invoice paid.");
    } catch (error) {
      if (error instanceof ServiceError) return fail(error.message, error.fields);
      throw error;
    }
  });
}
