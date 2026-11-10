import { useState } from "react";
import { useForm } from "@tanstack/react-form";
import { createFileRoute, Link, useNavigate, useRouter } from "@tanstack/react-router";
import { z } from "zod";
import { api, clearSession } from "../api.ts";
import { ErrorNotice, Field } from "../components.tsx";

export const Route = createFileRoute("/login")({ component: Login });
const schema = z.object({ email: z.email(), password: z.string().min(1, "Enter your password") });

function Login() {
  const navigate = useNavigate();
  const router = useRouter();
  const [error, setError] = useState<unknown>();
  const form = useForm({
    defaultValues: { email: "", password: "" },
    validators: { onSubmit: schema },
    onSubmit: async ({ value, formApi }) => {
      setError(undefined);
      try {
        // Session tokens belong in HttpOnly cookies, not a query/mutation cache.
        await api.auth.login(value);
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
      <h2>Log in</h2>
      <ErrorNotice error={error} />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void form.handleSubmit();
        }}
      >
        <form.Field name="email">
          {(field) => (
            <Field label="Email" errors={field.state.meta.errors}>
              <input
                name={field.name}
                type="email"
                autoComplete="username"
                data-testid="login-email"
                required
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={(event) => field.handleChange(event.target.value)}
              />
            </Field>
          )}
        </form.Field>
        <form.Field name="password">
          {(field) => (
            <Field label="Password" errors={field.state.meta.errors}>
              <input
                name={field.name}
                type="password"
                autoComplete="current-password"
                data-testid="login-password"
                required
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={(event) => field.handleChange(event.target.value)}
              />
            </Field>
          )}
        </form.Field>
        <form.Subscribe selector={(state) => state.isSubmitting}>
          {(pending) => (
            <button data-testid="login-submit" disabled={pending}>
              {pending ? "Logging in…" : "Log in"}
            </button>
          )}
        </form.Subscribe>
      </form>
      <Link to="/signup">Create a business</Link>
    </section>
  );
}
