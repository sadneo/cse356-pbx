import { createFileRoute } from "@tanstack/react-router";
import { Typography } from "antd";
import { supportTicketInput } from "@pbx/contracts/api";
import { api, orpc, queryClient } from "../api.ts";
import { ErrorNotice, Page } from "../components.tsx";
import { useAppForm, useSubmission } from "../forms.tsx";
import { TicketList } from "../tickets.tsx";

export const Route = createFileRoute("/_authenticated/support")({ component: SupportPage });

function SupportPage() {
  const { error, submit } = useSubmission();
  const form = useAppForm({
    defaultValues: { subject: "", description: "" },
    validators: { onSubmit: supportTicketInput },
    onSubmit: ({ value, formApi }) =>
      submit(async () => {
        await api.support.tickets.create(value);
        formApi.reset();
        await queryClient.invalidateQueries({ queryKey: orpc.support.tickets.key() });
      }),
  });
  return (
    <Page>
      <Typography.Title level={2}>Support</Typography.Title>
      <ErrorNotice error={error} />
      <form.AppForm>
        <form.Form submit="Open ticket" pending="Opening ticket...">
          <form.AppField name="subject">
            {(field) => <field.Input label="Subject" required />}
          </form.AppField>
          <form.AppField name="description">
            {(field) => <field.TextArea label="Description" />}
          </form.AppField>
        </form.Form>
      </form.AppForm>
      <Typography.Title level={3}>Business tickets</Typography.Title>
      <TicketList />
    </Page>
  );
}
