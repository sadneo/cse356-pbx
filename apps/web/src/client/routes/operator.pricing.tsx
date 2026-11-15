import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Button, Flex, Input, Table, Tag, Tooltip, Typography, theme } from "antd";
import type { ColumnsType } from "antd/es/table";
import type { CompetitorPrices, PriceList } from "@pbx/contracts/api";
import { orpc, queryClient } from "../api.ts";
import { ErrorNotice } from "../components.tsx";
import { OperatorShell, requireOperatorSession } from "../operator.tsx";

export const Route = createFileRoute("/operator/pricing")({
  beforeLoad: requireOperatorSession,
  component: OperatorPricing,
});

type Value = string | number | null;
interface Row {
  key: string;
  label: string;
  format: (value: string | number) => string;
  ours: (prices: PriceList) => string | number;
  /** Null when other groups have no comparable value. */
  theirs: ((prices: CompetitorPrices) => Value) | null;
  set: (prices: PriceList, value: string) => void;
  integer?: boolean;
  /** Included allowances: more is better. */
  higherIsBetter?: boolean;
}

const usd = (value: string | number) => `$${value}`;
const perMinute = (value: string | number) => `$${value} / min`;
const plain = (value: string | number) => String(value);

const rows: Row[] = [
  {
    key: "plan",
    label: "Base plan",
    format: usd,
    ours: (p) => p.plan.price,
    theirs: (c) => c.plan.price,
    set: (p, v) => (p.plan.price = v),
  },
  {
    key: "includedExtensions",
    label: "Included extensions",
    format: plain,
    ours: (p) => p.plan.includedExtensions,
    theirs: (c) => c.plan.includedExtensions,
    set: (p, v) => (p.plan.includedExtensions = Number(v)),
    integer: true,
    higherIsBetter: true,
  },
  {
    key: "includedUsMinutes",
    label: "Included US minutes",
    format: plain,
    ours: (p) => p.plan.includedUsMinutes,
    theirs: (c) => c.plan.includedUsMinutes,
    set: (p, v) => (p.plan.includedUsMinutes = Number(v)),
    integer: true,
    higherIsBetter: true,
  },
  {
    key: "extension",
    label: "Additional extension",
    format: usd,
    ours: (p) => p.extension,
    theirs: (c) => c.extension,
    set: (p, v) => (p.extension = v),
  },
  {
    key: "localNumber",
    label: "Local number",
    format: usd,
    ours: (p) => p.localNumber,
    theirs: (c) => c.localNumber,
    set: (p, v) => (p.localNumber = v),
  },
  {
    key: "tollFreeNumber",
    label: "Toll-free number",
    format: usd,
    ours: (p) => p.tollFreeNumber,
    theirs: (c) => c.tollFreeNumber,
    set: (p, v) => (p.tollFreeNumber = v),
  },
  {
    key: "internationalCalling",
    label: "International calling add-on",
    format: usd,
    ours: (p) => p.internationalCalling,
    theirs: (c) => c.internationalCalling,
    set: (p, v) => (p.internationalCalling = v),
  },
  {
    key: "callRecording",
    label: "Call recording add-on",
    format: usd,
    ours: (p) => p.callRecording,
    theirs: (c) => c.callRecording,
    set: (p, v) => (p.callRecording = v),
  },
  {
    key: "usPerMinute",
    label: "US calls after included minutes",
    format: perMinute,
    ours: (p) => p.usage.usPerMinute,
    theirs: (c) => c.usPerMinute,
    set: (p, v) => (p.usage.usPerMinute = v),
  },
  {
    key: "tollFreeInPerMinute",
    label: "Incoming toll-free calls",
    format: perMinute,
    ours: (p) => p.usage.tollFreeInPerMinute,
    theirs: (c) => c.tollFreeInPerMinute,
    set: (p, v) => (p.usage.tollFreeInPerMinute = v),
  },
  {
    key: "intlMultiplier",
    label: "International multiplier (x vendor rate)",
    format: (value) => `x${value}`,
    ours: (p) => p.usage.intlMultiplier,
    theirs: null,
    set: (p, v) => (p.usage.intlMultiplier = v),
  },
  {
    key: "intlMinimumPerMinute",
    label: "International minimum",
    format: perMinute,
    ours: (p) => p.usage.intlMinimumPerMinute,
    theirs: null,
    set: (p, v) => (p.usage.intlMinimumPerMinute = v),
  },
];

const valid = (row: Row, value: string) =>
  (row.integer ? /^\d{1,6}$/ : /^\d{1,4}(\.\d{1,4})?$/).test(value);

function OperatorPricing() {
  const { token } = theme.useToken();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const live = useQuery(orpc.operatorBilling.prices.get.queryOptions({ input: {}, staleTime: 0 }));
  const competitors = useQuery(
    orpc.operatorBilling.competitors.queryOptions({
      input: {},
      staleTime: 0,
      refetchOnWindowFocus: false,
    }),
  );
  const save = useMutation(
    orpc.operatorBilling.prices.update.mutationOptions({
      onSuccess: async (saved) => {
        queryClient.setQueryData(orpc.operatorBilling.prices.get.queryKey({ input: {} }), saved);
        await queryClient.invalidateQueries({ queryKey: orpc.catalog.key() });
        setDrafts({});
      },
    }),
  );

  const groups = competitors.data?.groups ?? [];
  const edited = Object.entries(drafts).filter(([, value]) => value.trim() !== "");
  const invalid = edited.some(
    ([key, value]) =>
      !valid(
        rows.find((r) => r.key === key)!,
        value.trim(),
      ),
  );

  function best(row: Row, prices: PriceList): number | null {
    if (!row.theirs) return null;
    const values = [
      row.ours(prices),
      ...groups.map((group) => (group.prices ? row.theirs!(group.prices) : null)),
    ]
      .filter((value): value is string | number => value !== null)
      .map(Number);
    if (values.length < 2) return null;
    return row.higherIsBetter ? Math.max(...values) : Math.min(...values);
  }

  function cell(row: Row, value: Value, prices: PriceList) {
    if (value === null) return <Typography.Text type="secondary">-</Typography.Text>;
    const winner = Number(value) === best(row, prices);
    return (
      <Flex gap="small" align="center">
        <Typography.Text {...(winner ? { strong: true, type: "success" as const } : {})}>
          {row.format(value)}
        </Typography.Text>
        {winner && <Tag color="success">{row.higherIsBetter ? "most" : "lowest"}</Tag>}
      </Flex>
    );
  }

  function submit() {
    if (!live.data) return;
    const prices = structuredClone(live.data.prices);
    for (const [key, value] of edited)
      rows.find((row) => row.key === key)!.set(prices, value.trim());
    save.mutate({ expectedVersion: live.data.version, prices });
  }

  const ourTint = { style: { background: token.colorPrimaryBg } };
  const columns: ColumnsType<Row> = live.data
    ? [
        { title: "Item", dataIndex: "label", rowScope: "row" },
        {
          title: "cattle-not-pets (live)",
          key: "ours",
          onHeaderCell: () => ourTint,
          onCell: () => ourTint,
          render: (_, row) => cell(row, row.ours(live.data.prices), live.data.prices),
        },
        ...groups.map((group) => ({
          title: group.error ? (
            <Tooltip title={group.error}>
              <span>
                {group.group} <Typography.Text type="danger">(unavailable)</Typography.Text>
              </span>
            </Tooltip>
          ) : (
            group.group
          ),
          key: group.group,
          render: (_: unknown, row: Row) =>
            cell(
              row,
              group.prices && row.theirs ? row.theirs(group.prices) : null,
              live.data.prices,
            ),
        })),
        {
          title: "New price",
          key: "draft",
          width: 160,
          render: (_, row) => {
            const value = drafts[row.key] ?? "";
            return (
              <Input
                size="small"
                aria-label={`New ${row.label}`}
                placeholder={String(row.ours(live.data.prices))}
                value={value}
                status={value.trim() && !valid(row, value.trim()) ? "error" : ""}
                onChange={(event) => setDrafts({ ...drafts, [row.key]: event.target.value })}
              />
            );
          },
        },
      ]
    : [];

  return (
    <OperatorShell title="Pricing">
      <Typography.Text type="secondary">
        All prices are per 7-day billing period. New prices apply to new purchases and to calls
        answered after saving; existing subscriptions keep the price they were bought at. Leave a
        box empty to keep the current price.
      </Typography.Text>
      <Flex gap="small" wrap align="center">
        <Button loading={competitors.isFetching} onClick={() => void competitors.refetch()}>
          Refresh
        </Button>
        {groups[0] && (
          <Typography.Text type="secondary">
            Other groups fetched at {new Date(groups[0].fetchedAt).toLocaleTimeString()}
          </Typography.Text>
        )}
        {live.data && (
          <Typography.Text type="secondary">
            Live price list version {live.data.version}, saved{" "}
            {new Date(live.data.updatedAt).toLocaleString()}
          </Typography.Text>
        )}
      </Flex>
      <ErrorNotice error={live.error ?? competitors.error} />
      <Table<Row>
        rowKey="key"
        size="small"
        bordered
        pagination={false}
        scroll={{ x: 900 }}
        loading={live.isPending}
        dataSource={rows}
        columns={columns}
      />
      <ErrorNotice error={save.error} />
      <Flex gap="small" justify="end">
        <Button disabled={!edited.length || save.isPending} onClick={() => setDrafts({})}>
          Clear
        </Button>
        <Button
          type="primary"
          disabled={!edited.length || invalid || !live.data}
          loading={save.isPending}
          onClick={submit}
        >
          Save prices
        </Button>
      </Flex>
    </OperatorShell>
  );
}
