import { useQuery } from "@tanstack/react-query";
import { Card, Flex, Statistic, Table, Typography } from "antd";
import { orpc } from "./api.ts";
import { ErrorNotice } from "./components.tsx";

export function CustomerGrowth() {
  const growth = useQuery(
    orpc.operatorBilling.growth.queryOptions({ input: {}, refetchInterval: 30_000 }),
  );
  const data = growth.data;
  const format = (value: string) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      dateStyle: "short",
      timeStyle: "short",
    }).format(new Date(value));
  return (
    <Card title="Customer growth">
      <ErrorNotice error={growth.error} />
      <Typography.Paragraph type="secondary">
        New businesses and completed card onboarding over seven calendar days including today,
        updated every 30 seconds. The previous week uses the same cutoff time. Times are New York
        time.
      </Typography.Paragraph>
      {data && (
        <>
          <Typography.Paragraph>
            {format(data.periodStart)} - {format(data.periodEnd)}
          </Typography.Paragraph>
          <Flex gap="large" wrap>
            <Statistic
              title="New businesses"
              value={data.signups}
              suffix={`(previous: ${data.previousSignups})`}
            />
            <Statistic
              title="Completed onboarding"
              value={data.activations}
              suffix={`(previous: ${data.previousActivations})`}
            />
          </Flex>
        </>
      )}
      <Table
        rowKey="hour"
        size="small"
        loading={growth.isPending}
        dataSource={data?.hours ?? []}
        pagination={{ pageSize: 24, showSizeChanger: false }}
        columns={[
          { title: "Hour (New York)", dataIndex: "hour", render: format },
          { title: "New businesses", dataIndex: "signups" },
          { title: "Completed onboarding", dataIndex: "activations" },
        ]}
      />
    </Card>
  );
}
