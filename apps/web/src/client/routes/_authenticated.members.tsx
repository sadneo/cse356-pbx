import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { Alert, Table, Typography } from "antd";
import { z } from "zod";
import { api, orpc } from "../api.ts";
import { ErrorNotice, Page } from "../components.tsx";
import { useAppForm, useSubmission } from "../forms.tsx";

export const Route = createFileRoute("/_authenticated/members")({
  beforeLoad: ({ context }) => {
    if (context.actor.role !== "admin") throw redirect({ to: "/" });
  },
  component: Members,
});
function Members() {
  const members = useQuery(orpc.users.list.queryOptions({ input: {} }));
  const queryClient = useQueryClient();
  const { error, submit } = useSubmission();
  const [created, setCreated] = useState(false);
  const form = useAppForm({
    defaultValues: { name: "", email: "", password: "" },
    validators: {
      onSubmit: z.object({
        name: z.string().min(1).max(200),
        email: z.email(),
        password: z.string().min(8).max(256),
      }),
    },
    onSubmit: ({ value, formApi }) =>
      submit(async () => {
        setCreated(false);
        // Password-bearing variables must not be retained in a mutation cache.
        await api.users.create(value);
        formApi.reset();
        setCreated(true);
        await queryClient.invalidateQueries({ queryKey: orpc.users.key() });
      }),
  });
  return (
    <Page>
      <Typography.Title level={2}>Members</Typography.Title>
      <ErrorNotice error={members.error} />
      <Table
        rowKey="id"
        pagination={false}
        loading={members.isPending}
        dataSource={members.data ?? []}
        columns={[
          { title: "Name", dataIndex: "name" },
          { title: "Email", dataIndex: "email" },
          { title: "Role", dataIndex: "role" },
        ]}
      />
      <Typography.Title level={3}>Create member</Typography.Title>
      <ErrorNotice error={error} />
      {created && <Alert type="success" showIcon role="status" title="Member created." />}
      <form.AppForm>
        <form.Form submit="Create member" pending="Creating...">
          {(
            [
              { name: "name", label: "Name", type: "text", autoComplete: "name" },
              { name: "email", label: "Email", type: "email", autoComplete: "username" },
              {
                name: "password",
                label: "Initial password",
                type: "password",
                autoComplete: "new-password",
              },
            ] as const
          ).map(({ name, label, type, autoComplete }) => (
            <form.AppField key={name} name={name}>
              {(field) => (
                <field.Input label={label} type={type} autoComplete={autoComplete} required />
              )}
            </form.AppField>
          ))}
        </form.Form>
      </form.AppForm>
    </Page>
  );
}
