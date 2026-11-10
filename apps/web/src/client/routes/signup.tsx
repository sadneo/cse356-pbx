import { useState } from "react";
import { useForm } from "@tanstack/react-form";
import { createFileRoute, Link, useNavigate, useRouter } from "@tanstack/react-router";
import { z } from "zod";
import { api, clearSession } from "../api.ts";
import { ErrorNotice, Field } from "../components.tsx";

export const Route = createFileRoute("/signup")({ component: Signup });
const schema = z.object({
  businessName: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  timezone: z
    .string()
    .min(1)
    .refine((value) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }, "Enter a valid IANA timezone"),
  email: z.email(),
  password: z.string().min(8).max(256),
});
const fields = [
  { name: "businessName", label: "Business name", type: "text", autoComplete: "organization" },
  { name: "name", label: "Name", type: "text", autoComplete: "name" },
  { name: "timezone", label: "Timezone", type: "text", autoComplete: "off" },
  { name: "email", label: "Email", type: "email", autoComplete: "username" },
  { name: "password", label: "Password", type: "password", autoComplete: "new-password" },
] as const;

function Signup() {
  const navigate = useNavigate();
  const router = useRouter();
  const [error, setError] = useState<unknown>();
  const form = useForm({
    defaultValues: {
      businessName: "",
      name: "",
      timezone: "America/New_York",
      email: "",
      password: "",
    },
    validators: { onSubmit: schema },
    onSubmit: async ({ value, formApi }) => {
      setError(undefined);
      try {
        await api.auth.signup(value);
        formApi.reset();
        await clearSession();
        router.clearCache();
        await navigate({ to: "/", replace: true });
      } catch (cause) {
        setError(cause);
      }
    },
  });
  return (
    <section>
      <h2>Create a business</h2>
      <p>
        Development slice: plan selection, purchasing, and card onboarding are not implemented yet.
      </p>
      <ErrorNotice error={error} />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void form.handleSubmit();
        }}
      >
        {fields.map(({ name, label, type, autoComplete }) => (
          <form.Field key={name} name={name}>
            {(field) => (
              <Field label={label} errors={field.state.meta.errors}>
                <input
                  name={name}
                  type={type}
                  autoComplete={autoComplete}
                  required
                  value={field.state.value}
                  onBlur={field.handleBlur}
                  onChange={(event) => field.handleChange(event.target.value)}
                />
              </Field>
            )}
          </form.Field>
        ))}
        <form.Subscribe selector={(state) => state.isSubmitting}>
          {(pending) => (
            <button disabled={pending}>{pending ? "Creating…" : "Create business"}</button>
          )}
        </form.Subscribe>
      </form>
      <Link to="/login">Already have an account? Log in</Link>
    </section>
  );
}
