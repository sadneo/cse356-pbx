import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Alert, Typography } from "antd";
import { z } from "zod";
import { api, orpc } from "../api.ts";
import { useAuthentication } from "../authentication.ts";
import { AuthPage, ErrorNotice } from "../components.tsx";
import { useAppForm } from "../forms.tsx";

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
  const { error, authenticate } = useAuthentication();
  const plan = useQuery(orpc.catalog.queryOptions({ input: {} })).data?.plan;
  const form = useAppForm({
    defaultValues: {
      businessName: "",
      name: "",
      timezone: "America/New_York",
      email: "",
      password: "",
    },
    validators: { onSubmit: schema },
    onSubmit: ({ value, formApi }) =>
      authenticate(() => api.auth.signup(value), formApi.reset, "/billing"),
  });
  return (
    <AuthPage>
      <Typography.Title level={2}>Create a business</Typography.Title>
      <Typography.Paragraph type="secondary">
        More business phone for your budget. Designed for fast, reliable business conversations.
      </Typography.Paragraph>
      {plan && (
        <Alert
          type="info"
          title={`$${plan.price} every 7 days, including ${plan.includedExtensions} extensions and ${plan.includedUsMinutes} shared US minutes. Next, securely add a card and pay the prorated first invoice.`}
        />
      )}
      <ErrorNotice error={error} />
      <form.AppForm>
        <form.Form submit="Create business" pending="Creating...">
          {fields.map(({ name, label, type, autoComplete }) => (
            <form.AppField key={name} name={name}>
              {(field) => (
                <field.Input label={label} type={type} autoComplete={autoComplete} required />
              )}
            </form.AppField>
          ))}
        </form.Form>
      </form.AppForm>
      <Link to="/login">Already have an account? Log in</Link>
      <Link to="/pricing">View all prices before signing up</Link>
    </AuthPage>
  );
}
