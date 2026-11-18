import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  Alert,
  Button,
  Card,
  Flex,
  Input,
  Switch,
  Popconfirm,
  Table,
  Tag,
  Tooltip,
  Typography,
  theme,
} from "antd";
import type { ColumnsType } from "antd/es/table";
import type { CompetitorPrices, PriceList, PublicApiOutputs } from "@pbx/contracts/api";
import { orpc, queryClient } from "../api.ts";
import { ErrorNotice } from "../components.tsx";
import { OperatorShell, requireOperatorSession } from "../operator.tsx";
import { CustomerGrowth } from "../customer-growth.tsx";

export const Route = createFileRoute("/operator/pricing")({
  beforeLoad: requireOperatorSession,
  component: OperatorPricing,
});

type Value = string | number | null;
type Costs = PublicApiOutputs["operatorBilling"]["prices"]["get"]["costs"];
interface Row {
  key: string;
  label: string;
  format: (value: string | number) => string;
  ours: (prices: PriceList) => string | number;
  /** Null when other groups have no comparable value. */
  theirs: ((prices: CompetitorPrices) => Value) | null;
  set: (prices: PriceList, value: string) => void;
  /** The lowest price that does not lose money, or null when nothing is at stake. */
  cost?: (costs: Costs, prices: PriceList) => string | number;
  integer?: boolean;
  /** Included allowances: more is better. */
  higherIsBetter?: boolean;
}

/** Pads to whole cents ("9.5" -> "9.50") and keeps finer precision ("0.0515"). */
const cents = (value: string | number) => {
  const [whole, fraction = ""] = String(value).split(".");
  return `${whole}.${fraction.padEnd(2, "0")}`;
};
const usd = (value: string | number) => `$${cents(value)}`;
const perMinute = (value: string | number) => `$${cents(value)} / min`;
const plain = (value: string | number) => String(value);

const rows: Row[] = [
  {
    key: "plan",
    label: "Base plan",
    format: usd,
    ours: (p) => p.plan.price,
    theirs: (c) => c.plan.price,
    set: (p, v) => (p.plan.price = v),
    cost: (c, p) => Math.round(Number(c.usPerMinute) * p.plan.includedUsMinutes * 10000) / 10000,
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
    cost: (c) => c.extension,
  },
  {
    key: "localNumber",
    label: "Local number",
    format: usd,
    ours: (p) => p.localNumber,
    theirs: (c) => c.localNumber,
    set: (p, v) => (p.localNumber = v),
    cost: (c) => c.localNumber,
  },
  {
    key: "tollFreeNumber",
    label: "Toll-free number",
    format: usd,
    ours: (p) => p.tollFreeNumber,
    theirs: (c) => c.tollFreeNumber,
    set: (p, v) => (p.tollFreeNumber = v),
    cost: (c) => c.tollFreeNumber,
  },
  {
    key: "internationalCalling",
    label: "International calling add-on",
    format: usd,
    ours: (p) => p.internationalCalling,
    theirs: (c) => c.internationalCalling,
    set: (p, v) => (p.internationalCalling = v),
    cost: (c) => c.internationalCalling,
  },
  {
    key: "callRecording",
    label: "Call recording add-on",
    format: usd,
    ours: (p) => p.callRecording,
    theirs: (c) => c.callRecording,
    set: (p, v) => (p.callRecording = v),
    cost: (c) => c.callRecording,
  },
  {
    key: "usPerMinute",
    label: "US calls after included minutes",
    format: perMinute,
    ours: (p) => p.usage.usPerMinute,
    theirs: (c) => c.usPerMinute,
    set: (p, v) => (p.usage.usPerMinute = v),
    cost: (c) => c.usPerMinute,
  },
  {
    key: "tollFreeInPerMinute",
    label: "Incoming toll-free calls",
    format: perMinute,
    ours: (p) => p.usage.tollFreeInPerMinute,
    theirs: (c) => c.tollFreeInPerMinute,
    set: (p, v) => (p.usage.tollFreeInPerMinute = v),
    cost: (c) => c.tollFreeInPerMinute,
  },
  {
    key: "intlMultiplier",
    label: "International multiplier (x vendor rate)",
    format: (value) => `x${value}`,
    ours: (p) => p.usage.intlMultiplier,
    theirs: null,
    set: (p, v) => (p.usage.intlMultiplier = v),
    cost: (c) => c.intlMultiplier,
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
  const live = useQuery(
    orpc.operatorBilling.prices.get.queryOptions({
      input: {},
      staleTime: 0,
      refetchInterval: 15_000,
    }),
  );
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
  const row = (key: string) => rows.find((candidate) => candidate.key === key)!;
  const invalid = edited.some(([key, value]) => !valid(row(key), value.trim()));

  /** Live prices with every valid draft applied: what Save would send. */
  function proposed(prices: PriceList) {
    const next = structuredClone(prices);
    for (const [key, value] of edited)
      if (valid(row(key), value.trim())) row(key).set(next, value.trim());
    return next;
  }

  const belowCost = (item: Row, prices: PriceList, costs: Costs) =>
    !!item.cost && Number(item.ours(prices)) < Number(item.cost(costs, prices));

  function best(item: Row, prices: PriceList): number | null {
    if (!item.theirs) return null;
    const values = [
      item.ours(prices),
      ...groups.map((group) => (group.prices ? item.theirs!(group.prices) : null)),
    ]
      .filter((value): value is string | number => value !== null)
      .map(Number);
    if (values.length < 2) return null;
    return item.higherIsBetter ? Math.max(...values) : Math.min(...values);
  }

  function cell(item: Row, value: Value, prices: PriceList, warn = false) {
    if (value === null) return <Typography.Text type="secondary">-</Typography.Text>;
    const winner = Number(value) === best(item, prices);
    return (
      <Flex gap="small" align="center" wrap>
        <Typography.Text {...(winner ? { strong: true, type: "success" as const } : {})}>
          {item.format(value)}
        </Typography.Text>
        {winner && <Tag color="success">{item.higherIsBetter ? "most" : "lowest"}</Tag>}
        {warn && <Tag color="warning">below cost</Tag>}
      </Flex>
    );
  }

  const next = live.data ? proposed(live.data.prices) : null;
  const losing =
    live.data && next ? rows.filter((item) => belowCost(item, next, live.data.costs)) : [];

  function submit() {
    if (!live.data || !next) return;
    save.mutate({ expectedVersion: live.data.version, prices: next });
  }

  const ourTint = { style: { background: token.colorPrimaryBg } };
  const costTint = { style: { background: token.colorFillSecondary } };
  const columns: ColumnsType<Row> = live.data
    ? [
        { title: "Item", dataIndex: "label", rowScope: "row" },
        {
          title: "cattle-not-pets (live)",
          key: "ours",
          onHeaderCell: () => ourTint,
          onCell: () => ourTint,
          render: (_, item) =>
            cell(
              item,
              item.ours(live.data.effectivePrices),
              live.data.effectivePrices,
              belowCost(item, live.data.effectivePrices, live.data.costs),
            ),
        },
        {
          title: "Regular price / renewal",
          key: "regular",
          render: (_, item) => item.format(item.ours(live.data.prices)),
        },
        {
          title: "Our cost",
          key: "cost",
          onHeaderCell: () => costTint,
          onCell: () => costTint,
          render: (_, item) =>
            item.cost ? (
              item.format(item.cost(live.data.costs, next ?? live.data.prices))
            ) : (
              <Typography.Text type="secondary">-</Typography.Text>
            ),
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
          render: (_: unknown, item: Row) =>
            cell(
              item,
              group.prices && item.theirs ? item.theirs(group.prices) : null,
              live.data.effectivePrices,
            ),
        })),
        {
          title: "New price",
          key: "draft",
          width: 160,
          render: (_, item) => {
            const value = drafts[item.key]?.trim() ?? "";
            const status = !value
              ? ""
              : !valid(item, value)
                ? "error"
                : next && belowCost(item, next, live.data.costs)
                  ? "warning"
                  : "";
            return (
              <Input
                size="small"
                aria-label={`New ${item.label}`}
                placeholder={String(item.ours(live.data.prices))}
                value={drafts[item.key] ?? ""}
                status={status}
                onChange={(event) => setDrafts({ ...drafts, [item.key]: event.target.value })}
              />
            );
          },
        },
      ]
    : [];

  const lossList = losing.map((item) => item.label.toLowerCase()).join(", ");
  return (
    <OperatorShell title="Pricing">
      <Card title="Scheduled flash sale">
        <Flex gap="middle" align="center" wrap>
          <Switch
            aria-label="Enable scheduled flash sale"
            checked={live.data?.flashSale.enabled ?? false}
            disabled={!live.data || edited.length > 0}
            loading={save.isPending}
            onChange={(enabled) =>
              live.data &&
              save.mutate({
                expectedVersion: live.data.version,
                prices: live.data.prices,
                flashSaleEnabled: enabled,
              })
            }
          />
          <Typography.Text>
            Daily 3-7 AM and Monday/Wednesday 3:30-4:50 PM, America/New_York.
          </Typography.Text>
          <Tag color={live.data?.flashSale.active ? "green" : "default"}>
            {live.data?.flashSale.active ? "SALE ACTIVE: all prices $0" : "Regular prices active"}
          </Tag>
        </Flex>
        <Typography.Paragraph>
          Sale purchases are free through the current billing period and renew at the regular prices
          saved here. Calls starting during a sale are free. Turning the schedule off restores
          regular prices immediately.
        </Typography.Paragraph>
        {live.data?.flashSale.nextChangeAt && (
          <Typography.Text>
            Next change:{" "}
            {new Intl.DateTimeFormat("en-US", {
              timeZone: "America/New_York",
              dateStyle: "medium",
              timeStyle: "short",
            }).format(new Date(live.data.flashSale.nextChangeAt))}{" "}
            New York time.
          </Typography.Text>
        )}
      </Card>
      <CustomerGrowth />
      <Typography.Text type="secondary">
        All prices are per 7-day billing period. New prices apply to new purchases and to calls
        answered after saving; existing subscriptions keep the price they were bought at. Leave a
        box empty to keep the current price. Our cost is the lowest price that does not lose money
        after provider costs and card fees; the base plan&apos;s assumes every included minute goes
        to the most expensive US route.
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
        scroll={{ x: 1000 }}
        loading={live.isPending}
        dataSource={rows}
        columns={columns}
      />
      {losing.length > 0 && (
        <Alert
          type="warning"
          showIcon
          title={`${edited.length ? "These prices would be" : "Live prices are"} below our cost: ${lossList}.`}
        />
      )}
      <ErrorNotice error={save.error} />
      <Flex gap="small" justify="end">
        <Button disabled={!edited.length || save.isPending} onClick={() => setDrafts({})}>
          Clear
        </Button>
        <Popconfirm
          disabled={!losing.length}
          title="Save prices below cost?"
          description={`We would lose money on: ${lossList}.`}
          okText="Save anyway"
          onConfirm={submit}
        >
          <Button
            type="primary"
            disabled={!edited.length || invalid || !live.data}
            loading={save.isPending}
            onClick={losing.length ? undefined : submit}
          >
            Save prices
          </Button>
        </Popconfirm>
      </Flex>
    </OperatorShell>
  );
}
