import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Button, Table, Typography } from "antd";
import { z } from "zod";
import { orpc } from "../api.ts";
import { ErrorNotice, Page } from "../components.tsx";
import { useAppForm } from "../forms.tsx";
import { Recordings } from "../media.tsx";

export const Route = createFileRoute("/_authenticated/calls")({
  validateSearch: z.object({ q: z.string().max(100).catch("") }),
  component: CallsPage,
});

function CallsPage() {
  const { q } = Route.useSearch();
  return <Calls key={q} q={q} />;
}

function Calls({ q }: { q: string }) {
  const { actor } = Route.useRouteContext();
  const navigate = Route.useNavigate();
  const calls = useQuery(orpc.calls.list.queryOptions({ input: { q } }));
  const form = useAppForm({
    defaultValues: { q },
    validators: { onSubmit: z.object({ q: z.string().max(100) }) },
    onSubmit: async ({ value }) => {
      await navigate({ search: value });
    },
  });
  return (
    <Page>
      <Typography.Title level={2}>Call history</Typography.Title>
      <form.AppForm>
        <form.Form submit="Search">
          <form.AppField name="q">{(field) => <field.Input label="Phone number" />}</form.AppField>
        </form.Form>
      </form.AppForm>
      <div>
        <Button onClick={() => void calls.refetch()} disabled={calls.isFetching}>
          Refresh calls
        </Button>
      </div>
      <ErrorNotice error={calls.error} />
      <Table
        rowKey="id"
        pagination={false}
        loading={calls.isPending}
        dataSource={calls.data?.items ?? []}
        locale={{ emptyText: calls.isPending ? "Loading calls..." : "No calls found." }}
        columns={[
          {
            title: "Ended",
            dataIndex: "endedAt",
            render: (endedAt: string) => new Date(endedAt).toLocaleString(),
          },
          { title: "Direction", dataIndex: "direction" },
          { title: "Caller", dataIndex: "caller" },
          { title: "Callee", dataIndex: "callee" },
          { title: "Outcome", dataIndex: "outcome" },
          {
            title: "Answered",
            dataIndex: "answeredSeconds",
            render: (seconds: number) => `${seconds}s`,
          },
          {
            title: "Billable",
            dataIndex: "billableSeconds",
            render: (seconds: number) => `${seconds}s`,
          },
        ]}
      />
      {actor.role === "admin" && <Recordings />}
    </Page>
  );
}
