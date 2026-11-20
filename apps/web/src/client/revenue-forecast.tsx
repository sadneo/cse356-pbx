import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card, Flex, Select, Table, Typography } from "antd";
import { orpc } from "./api.ts";
import { ErrorNotice } from "./components.tsx";

export function RevenueForecast() {
  const [days, setDays] = useState(14);
  const forecast = useQuery(
    orpc.operatorBilling.forecast.queryOptions({ input: { days }, refetchInterval: 30_000 }),
  );
  const money = (cents: string) => `$${(Number(cents) / 100).toFixed(2)}`;
  return (
    <Card title="Expected billing income">
      <Flex vertical gap="middle">
        <Typography.Paragraph type="secondary">
          Scheduled renewals at each customer's saved prices, plus known unbilled usage and deferred
          balances. Assumes future renewals are paid. Future call usage, new purchases, payment
          retries and provider costs are excluded. Dates use New York time. Amounts below the
          payment minimum carry forward.
        </Typography.Paragraph>
        <Select
          aria-label="Forecast horizon"
          value={days}
          onChange={setDays}
          options={[
            { value: 7, label: "Next 7 days" },
            { value: 14, label: "Next 14 days" },
            { value: 28, label: "Next 28 days" },
          ]}
        />
        <ErrorNotice error={forecast.error} />
        {forecast.data && (
          <Typography.Text>
            Outstanding open invoices: {money(forecast.data.outstandingCents)} (separate from this
            forecast).
          </Typography.Text>
        )}
        <Table
          rowKey="date"
          size="small"
          loading={forecast.isPending}
          dataSource={forecast.data?.days ?? []}
          pagination={false}
          columns={[
            { title: "Date (New York)", dataIndex: "date" },
            { title: "Recurring", dataIndex: "recurringCents", render: money },
            { title: "Known usage", dataIndex: "knownUsageCents", render: money },
            { title: "Existing deferred balances", dataIndex: "deferredCents", render: money },
            { title: "Expected card charges", dataIndex: "expectedChargeCents", render: money },
          ]}
        />
      </Flex>
    </Card>
  );
}
