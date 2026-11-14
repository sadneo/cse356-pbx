import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Alert, Button, Table, Tag, Typography } from "antd";
import { z } from "zod";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { api, orpc } from "../api.ts";
import { ErrorNotice, Page, useDialTargets } from "../components.tsx";
import { useAppForm, useSubmission } from "../forms.tsx";

export const Route = createFileRoute("/_authenticated/extensions")({ component: Extensions });

type Extension = PublicApiOutputs["extensions"]["list"][number];
const forwards = [
  ["forwardAlways", "Forward always"],
  ["forwardBusy", "Forward when busy"],
  ["forwardNoAnswer", "Forward on no answer"],
] as const;

function Extensions() {
  const { actor } = Route.useRouteContext();
  const extensions = useQuery(orpc.extensions.list.queryOptions({ input: {} }));
  const [editing, setEditing] = useState<Extension>();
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
          {
            title: "Forwarding",
            key: "forwarding",
            render: (_, extension: Extension) =>
              forwards
                .filter(([key]) => extension[key])
                .map(([key, label]) => `${label}: ${extension[key]}`)
                .join("; ") || "None",
          },
          {
            title: "Also rings",
            key: "externalNumbers",
            render: (_, extension: Extension) => extension.externalNumbers.join(", ") || "None",
          },
          ...(actor.role === "admin"
            ? [
                {
                  title: "Actions",
                  key: "actions",
                  render: (_: unknown, extension: Extension) => (
                    <Button onClick={() => setEditing(extension)}>Edit forwarding</Button>
                  ),
                },
              ]
            : []),
        ]}
      />
      {editing && (
        <EditForwarding key={editing.id} extension={editing} onDone={() => setEditing(undefined)} />
      )}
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

function EditForwarding({ extension, onDone }: { extension: Extension; onDone: () => void }) {
  const queryClient = useQueryClient();
  const targets = useDialTargets();
  const { error, submit } = useSubmission();
  const form = useAppForm({
    defaultValues: {
      forwardAlways: extension.forwardAlways ?? "",
      forwardBusy: extension.forwardBusy ?? "",
      forwardNoAnswer: extension.forwardNoAnswer ?? "",
      externalNumbers: extension.externalNumbers.join(", "),
    },
    onSubmit: ({ value }) =>
      submit(async () => {
        await api.extensions.update({
          id: extension.id,
          forwardAlways: value.forwardAlways || null,
          forwardBusy: value.forwardBusy || null,
          forwardNoAnswer: value.forwardNoAnswer || null,
          externalNumbers: value.externalNumbers
            .split(",")
            .map((number) => number.trim())
            .filter(Boolean),
        });
        await queryClient.invalidateQueries({ queryKey: orpc.extensions.key() });
        onDone();
      }),
  });
  const options = [
    { value: "", label: "None" },
    ...targets.options.filter((option) => option.value !== extension.number),
  ];
  return (
    <>
      <Typography.Title level={3}>Forwarding for {extension.number}</Typography.Title>
      <ErrorNotice error={error ?? targets.error} />
      <form.AppForm>
        <form.Form submit="Save forwarding" pending="Saving...">
          {forwards.map(([name, label]) => (
            <form.AppField key={name} name={name}>
              {(field) => <field.Select label={label} options={options} external />}
            </form.AppField>
          ))}
          <form.AppField name="externalNumbers">
            {(field) => (
              <field.Input label="Outside numbers to ring at the same time, comma separated" />
            )}
          </form.AppField>
        </form.Form>
      </form.AppForm>
      <Button onClick={onDone}>Cancel</Button>
    </>
  );
}
