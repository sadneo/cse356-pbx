import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Button, Flex, Input, Table, Tag } from "antd";
import { z } from "zod";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { orpc } from "../api.ts";
import { ErrorNotice } from "../components.tsx";
import { OperatorShell, requireOperatorSession, ViewAccountButton } from "../operator.tsx";

type Business = PublicApiOutputs["operator"]["businesses"]["list"]["items"][number];
const pageSize = 20;
const statusTags = {
  pending: { color: "default", label: "Payment pending" },
  active: { color: "success", label: "Active" },
  past_due: { color: "error", label: "Past due" },
} as const;

export const Route = createFileRoute("/operator/businesses")({
  beforeLoad: requireOperatorSession,
  validateSearch: z.object({
    q: z.string().max(200).default("").catch(""),
    page: z.number().int().min(1).default(1).catch(1),
  }),
  component: OperatorBusinesses,
});

function OperatorBusinesses() {
  const { q, page } = Route.useSearch();
  const navigate = Route.useNavigate();
  const businesses = useQuery(
    orpc.operator.businesses.list.queryOptions({
      input: { q, limit: pageSize, offset: (page - 1) * pageSize },
      placeholderData: keepPreviousData,
    }),
  );
  return (
    <OperatorShell title="Businesses">
      <Flex gap="small" wrap>
        <Input.Search
          key={q}
          aria-label="Search businesses"
          placeholder="Business name or user email"
          defaultValue={q}
          allowClear
          enterButton="Search"
          maxLength={200}
          style={{ maxWidth: 480 }}
          onSearch={(value) => void navigate({ search: { q: value.trim(), page: 1 } })}
        />
        <Button disabled={businesses.isFetching} onClick={() => void businesses.refetch()}>
          Refresh
        </Button>
      </Flex>
      <ErrorNotice error={businesses.error} />
      <Table<Business>
        rowKey="id"
        loading={businesses.isPending}
        dataSource={businesses.data?.items ?? []}
        locale={{
          emptyText: businesses.isPending ? "Loading businesses..." : "No businesses found.",
        }}
        scroll={{ x: 800 }}
        pagination={{
          current: page,
          pageSize,
          total: businesses.data?.total ?? 0,
          showSizeChanger: false,
          onChange: (next) => void navigate({ search: { q, page: next } }),
        }}
        columns={[
          { title: "Business", dataIndex: "name" },
          {
            title: "Administrator",
            dataIndex: "adminEmail",
            render: (value: string | null) => value ?? "-",
          },
          {
            title: "Billing",
            dataIndex: "billingStatus",
            render: (value: Business["billingStatus"]) =>
              value ? (
                <Tag color={statusTags[value].color}>{statusTags[value].label}</Tag>
              ) : (
                <Tag>Unknown</Tag>
              ),
          },
          { title: "Users", dataIndex: "users" },
          { title: "Open tickets", dataIndex: "openTickets" },
          {
            title: "Signed up",
            dataIndex: "createdAt",
            render: (value: string) => new Date(value).toLocaleDateString(),
          },
          {
            title: "Account",
            key: "account",
            render: (_, row) => <ViewAccountButton businessId={row.id} />,
          },
        ]}
      />
    </OperatorShell>
  );
}
