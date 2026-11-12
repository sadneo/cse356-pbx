import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Alert, Button, Table, Tag, Typography } from "antd";
import { z } from "zod";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { api, orpc } from "../api.ts";
import { ErrorNotice, Page } from "../components.tsx";
import { useAppForm, useSubmission } from "../forms.tsx";

export const Route = createFileRoute("/_authenticated/extensions")({ component: Extensions });

function Extensions() {
  const { actor } = Route.useRouteContext();
  const extensions = useQuery(orpc.extensions.list.queryOptions({ input: {} }));
  return (
    <Page>
      <Typography.Title level={2}>Extensions</Typography.Title>
      <ErrorNotice error={extensions.error} />
      <Table
        rowKey="id"
        pagination={false}
        loading={extensions.isPending}
        dataSource={extensions.data ?? []}
        locale={{
          emptyText: extensions.isPending ? "Loading extensions..." : "No extensions yet.",
        }}
        columns={[
          { title: "Number", dataIndex: "number" },
          { title: "Display name", dataIndex: "displayName" },
          {
            title: "Status",
            dataIndex: "enabled",
            render: (enabled: boolean) =>
              enabled ? <Tag color="green">Enabled</Tag> : <Tag>Disabled</Tag>,
          },
        ]}
      />
      {actor.role === "admin" && <CreateExtension />}
    </Page>
  );
}

function CreateExtension() {
  const queryClient = useQueryClient();
  const members = useQuery(orpc.users.list.queryOptions({ input: {} }));
  const { error, submit } = useSubmission();
  const [credentials, setCredentials] = useState<PublicApiOutputs["extensions"]["create"]>();
  const form = useAppForm({
    defaultValues: { number: "", displayName: "", assignedUserId: "" },
    validators: {
      onSubmit: z.object({
        number: z.string().regex(/^\d{2,8}$/, "Use 2-8 digits"),
        displayName: z.string().min(1).max(200),
        assignedUserId: z.union([z.literal(""), z.uuid()]),
      }),
    },
    onSubmit: ({ value, formApi }) =>
      submit(async () => {
        setCredentials(undefined);
        // The one-time SIP password lives only in this mounted component.
        setCredentials(
          await api.extensions.create({ ...value, assignedUserId: value.assignedUserId || null }),
        );
        formApi.reset();
        await queryClient.invalidateQueries({ queryKey: orpc.extensions.key() });
      }),
  });
  return (
    <>
      <Typography.Title level={3}>Create extension</Typography.Title>
      <ErrorNotice error={error ?? members.error} />
      <form.AppForm>
        <form.Form submit="Create extension" pending="Creating...">
          {(
            [
              { name: "number", label: "Number" },
              { name: "displayName", label: "Display name" },
            ] as const
          ).map(({ name, label }) => (
            <form.AppField key={name} name={name}>
              {(field) => <field.Input label={label} required />}
            </form.AppField>
          ))}
          <form.AppField name="assignedUserId">
            {(field) => (
              <field.Select
                label="Assign to"
                disabled={!members.isSuccess}
                options={[
                  { value: "", label: "Unassigned" },
                  ...(members.data ?? []).map((member) => ({
                    value: member.id,
                    label: member.name,
                  })),
                ]}
              />
            )}
          </form.AppField>
        </form.Form>
      </form.AppForm>
      {credentials && (
        <Alert
          type="warning"
          showIcon
          role="region"
          aria-label="New extension credentials"
          title="Save this password now; it will not be returned again."
          description={
            <>
              <Typography.Paragraph>Runtime provisioning is asynchronous.</Typography.Paragraph>
              <pre
                id="credentials"
                data-testid="extension-credentials"
              >{`Username: ${credentials.sipUsername}\nPassword: ${credentials.sipPassword}\nDomain: ${credentials.realm}`}</pre>
            </>
          }
          action={<Button onClick={() => setCredentials(undefined)}>Dismiss credentials</Button>}
        />
      )}
    </>
  );
}
