import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Button, Popconfirm, Table, Typography } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { api, orpc } from "../api.ts";
import { ErrorNotice, Page } from "../components.tsx";
import { useAppForm, useSubmission } from "../forms.tsx";

export const Route = createFileRoute("/_authenticated/blocked-callers")({
  component: BlockedCallers,
});

type Entry = PublicApiOutputs["blockedCallers"]["list"][number];

function BlockedCallers() {
  const { actor } = Route.useRouteContext();
  const queryClient = useQueryClient();
  const entries = useQuery(orpc.blockedCallers.list.queryOptions({ input: {} }));
  const { error, submit } = useSubmission();
  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.blockedCallers.key() });
  const remove = (entry: Entry) =>
    submit(async () => {
      await api.blockedCallers.delete({ id: entry.id });
      await refresh();
    });
  const form = useAppForm({
    defaultValues: { number: "" },
    onSubmit: ({ value, formApi }) =>
      submit(async () => {
        await api.blockedCallers.create({ number: value.number.trim() });
        formApi.reset();
        await refresh();
      }),
  });
  return (
    <Page>
      <Typography.Title level={2}>Blocked callers</Typography.Title>
      <Typography.Paragraph>
        Calls from these numbers to the business's phone numbers are rejected.
      </Typography.Paragraph>
      <ErrorNotice error={entries.error ?? error} />
      <Table
        rowKey="id"
        pagination={false}
        loading={entries.isPending}
        dataSource={entries.data ?? []}
        locale={{ emptyText: entries.isPending ? "Loading..." : "No blocked callers." }}
        columns={[
          { title: "Number", dataIndex: "number" },
          ...(actor.role === "admin"
            ? [
                {
                  title: "Actions",
                  key: "actions",
                  render: (_: unknown, entry: Entry) => (
                    <Popconfirm
                      title={`Unblock ${entry.number}?`}
                      okText="Unblock"
                      onConfirm={() => remove(entry)}
                    >
                      <Button>Unblock</Button>
                    </Popconfirm>
                  ),
                },
              ]
            : []),
        ]}
      />
      {actor.role === "admin" && (
        <>
          <Typography.Title level={3}>Block a caller</Typography.Title>
          <form.AppForm>
            <form.Form submit="Block caller" pending="Blocking...">
              <form.AppField name="number">
                {(field) => <field.Input label="Number in E.164 format (+16315550100)" required />}
              </form.AppField>
            </form.Form>
          </form.AppForm>
        </>
      )}
    </Page>
  );
}
