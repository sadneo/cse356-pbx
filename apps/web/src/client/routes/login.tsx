import { createFileRoute, Link } from "@tanstack/react-router";
import { Typography } from "antd";
import { z } from "zod";
import { api } from "../api.ts";
import { useAuthentication } from "../authentication.ts";
import { AuthPage, ErrorNotice } from "../components.tsx";
import { useAppForm } from "../forms.tsx";

export const Route = createFileRoute("/login")({ component: Login });
const schema = z.object({
  email: z.union([z.literal("operator"), z.email()]),
  password: z.string().min(1, "Enter your password"),
});

function Login() {
  const { error, authenticate } = useAuthentication();
  const form = useAppForm({
    defaultValues: { email: "", password: "" },
    validators: { onSubmit: schema },
    onSubmit: ({ value, formApi }) =>
      value.email === "operator"
        ? authenticate(
            () => api.operator.auth.login({ username: "operator", password: value.password }),
            formApi.reset,
            "/operator/support",
          )
        : authenticate(() => api.auth.login(value), formApi.reset),
  });
  return (
    <AuthPage>
      <Typography.Title level={2}>Log in</Typography.Title>
      <ErrorNotice error={error} />
      <form.AppForm>
        <form.Form submit="Log in" pending="Logging in..." submitTestId="login-submit">
          <form.AppField name="email">
            {(field) => (
              <field.Input
                label="Email"
                autoComplete="username"
                data-testid="login-email"
                required
              />
            )}
          </form.AppField>
          <form.AppField name="password">
            {(field) => (
              <field.Input
                label="Password"
                type="password"
                autoComplete="current-password"
                data-testid="login-password"
                required
              />
            )}
          </form.AppField>
        </form.Form>
      </form.AppForm>
      <Link to="/signup">Create a business</Link>
      <Link to="/pricing">See plans and prices</Link>
    </AuthPage>
  );
}
