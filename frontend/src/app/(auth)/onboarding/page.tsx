import { redirect } from "next/navigation";
import { ActionForm } from "@/components/action-form";
import { TimezoneInput } from "@/components/timezone-input";
import { Field, inputClass } from "@/components/ui";
import { requireUser } from "@/lib/auth/guard";
import { createBusinessAction } from "../actions";

export const dynamic = "force-dynamic";

/** Shown to a logged-in user who does not belong to any business yet. */
export default async function OnboardingPage() {
  const auth = await requireUser();
  if (auth.tenant) redirect("/dashboard");

  return (
    <>
      <h1 className="mb-1 text-lg font-semibold text-slate-900">Set up your business</h1>
      <p className="mb-4 text-sm text-slate-600">
        Hello {auth.user.name}. Create the business that your phone numbers and extensions belong
        to.
      </p>
      <ActionForm
        action={createBusinessAction}
        submitLabel="Create business"
        pendingLabel="Creating…"
      >
        <Field label="Business name">
          <input name="name" required className={inputClass} />
        </Field>
        <Field label="Time zone">
          <TimezoneInput />
        </Field>
      </ActionForm>
    </>
  );
}
