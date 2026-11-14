import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Alert, Button, Popconfirm, Select, Table, Tag, Typography } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { api, orpc } from "../api.ts";
import { ErrorNotice, Page, useDialTargets } from "../components.tsx";
import { useAppForm, useSubmission } from "../forms.tsx";
import { date } from "../money.ts";

export const Route = createFileRoute("/_authenticated/numbers")({ component: Numbers });

type PhoneNumber = PublicApiOutputs["numbers"]["list"]["items"][number];
type Release = PublicApiOutputs["numbers"]["release"];

function Numbers() {
  const { actor } = Route.useRouteContext();
  const admin = actor.role === "admin";
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const numbers = useQuery(orpc.numbers.list.queryOptions({ input: {} }));
  const routes = useQuery(orpc.numberRoutes.list.queryOptions({ input: {} }));
  const targets = useDialTargets();
  const routeOf = (number: PhoneNumber) =>
    routes.data?.find((route) => route.id === number.id)?.destination ?? null;
  const { error, submit } = useSubmission();
  const [releasing, setReleasing] = useState<string>();
  const [released, setReleased] = useState<Release>();

  async function release(number: PhoneNumber) {
    setReleasing(number.id);
    await submit(async () => {
      setReleased(await api.numbers.release({ id: number.id }));
      await queryClient.invalidateQueries({ queryKey: orpc.numbers.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.subscriptions.key() });
    });
    setReleasing(undefined);
  }

  const setRoute = (number: PhoneNumber, destination: string) =>
    submit(async () => {
      await api.numberRoutes.set({ id: number.id, destination: destination || null });
      await queryClient.invalidateQueries({ queryKey: orpc.numberRoutes.key() });
    });

  return (
    <Page>
      <Typography.Title level={2}>Phone numbers</Typography.Title>
      {admin && (
        <div>
          <Button type="primary" onClick={() => void navigate({ to: "/numbers/buy" })}>
            Buy a phone number
          </Button>
        </div>
      )}
      <ErrorNotice error={numbers.error ?? routes.error ?? targets.error ?? error} />
      {released && (
        <Alert
          type="success"
          showIcon
          title={`${released.number.number} will be released on ${date(released.releaseAt)}. It keeps working until then.`}
        />
      )}
      <Table
        rowKey="id"
        pagination={false}
        loading={numbers.isPending}
        dataSource={numbers.data?.items ?? []}
        locale={{ emptyText: "No phone numbers yet." }}
        columns={[
          { title: "Number", dataIndex: "number" },
          {
            title: "Type",
            dataIndex: "kind",
            render: (kind: PhoneNumber["kind"]) => (kind === "local" ? "Local" : "Toll-free"),
          },
          {
            title: "Status",
            dataIndex: "status",
            render: (status: PhoneNumber["status"]) =>
              status === "active" ? (
                <Tag color="green">Active</Tag>
              ) : (
                <Tag color="gold">Release scheduled</Tag>
              ),
          },
          {
            title: "Incoming calls go to",
            key: "route",
            render: (_: unknown, number: PhoneNumber) =>
              admin ? (
                <Select
                  aria-label={`Route for ${number.number}`}
                  style={{ minWidth: 240 }}
                  value={routeOf(number) ?? ""}
                  options={[{ value: "", label: "Reject calls" }, ...targets.options]}
                  onChange={(destination: string) => void setRoute(number, destination)}
                />
              ) : routeOf(number) === null ? (
                "Reject calls"
              ) : (
                targets.label(routeOf(number))
              ),
          },
          { title: "Bought", dataIndex: "createdAt", render: date },
          ...(admin
            ? [
                {
                  title: "Actions",
                  key: "actions",
                  render: (_: unknown, number: PhoneNumber) =>
                    number.status === "active" && (
                      <Popconfirm
                        title={`Release ${number.number}?`}
                        description="Renewal stops now. The number keeps working until the current paid period ends and is not refunded."
                        okText="Release number"
                        cancelText="Keep number"
                        onConfirm={() => void release(number)}
                      >
                        <Button size="small" danger loading={releasing === number.id}>
                          Release
                        </Button>
                      </Popconfirm>
                    ),
                },
              ]
            : []),
        ]}
      />
      <Blocklist admin={admin} />
    </Page>
  );
}

function Blocklist({ admin }: { admin: boolean }) {
  const blocklist = useQuery(orpc.callerBlocklist.get.queryOptions({ input: {} }));
  return (
    <>
      <Typography.Title level={3}>Blocked callers</Typography.Title>
      <Typography.Paragraph>
        Incoming calls from these numbers are rejected and show as blocked in call history.
      </Typography.Paragraph>
      <ErrorNotice error={blocklist.error} />
      {blocklist.data &&
        (admin ? (
          <BlocklistForm key={blocklist.data.revision} numbers={blocklist.data.numbers} />
        ) : (
          <Typography.Paragraph>
            {blocklist.data.numbers.join(", ") || "No blocked callers."}
          </Typography.Paragraph>
        ))}
    </>
  );
}

function BlocklistForm({ numbers }: { numbers: string[] }) {
  const queryClient = useQueryClient();
  const { error, submit } = useSubmission();
  const form = useAppForm({
    defaultValues: { numbers },
    onSubmit: ({ value }) =>
      submit(async () => {
        await api.callerBlocklist.update({ numbers: value.numbers });
        await queryClient.invalidateQueries({ queryKey: orpc.callerBlocklist.key() });
      }),
  });
  return (
    <>
      <ErrorNotice error={error} />
      <form.AppForm>
        <form.Form submit="Save blocked callers" pending="Saving...">
          <form.AppField name="numbers">
            {(field) => <field.Tags label="Blocked numbers" placeholder="+16315550100" />}
          </form.AppField>
        </form.Form>
      </form.AppForm>
    </>
  );
}
