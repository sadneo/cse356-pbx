import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Button, Card, Flex, Tag, Typography } from "antd";
import { orpc } from "../api.ts";
import { ErrorNotice } from "../components.tsx";
import { PriceList } from "../prices.tsx";

export const Route = createFileRoute("/pricing")({ component: Pricing });

function Pricing() {
  const catalog = useQuery(orpc.catalog.queryOptions({ input: {} }));
  const plan = catalog.data?.plan;
  return (
    <main className="content pricing">
      <Flex vertical gap="large">
        <Flex justify="space-between" align="center" wrap gap="middle">
          <Typography.Text strong>cattle-not-pets PBX</Typography.Text>
          <Link to="/login">Log in</Link>
        </Flex>
        <div>
          <Tag color="green">Straightforward pricing. No signup fee.</Tag>
          <Typography.Title>More business phone for your budget.</Typography.Title>
          <Typography.Paragraph type="secondary">
            Designed for fast, reliable business conversations. Give your team room to grow with
            shared calling minutes, affordable extensions, and clear rates before you sign up.
          </Typography.Paragraph>
        </div>
        <ErrorNotice error={catalog.error} />
        <Card loading={catalog.isPending} title="One simple business plan">
          {plan && (
            <Flex vertical gap="middle" align="start">
              <Flex align="baseline" gap="small">
                <span className="price">${plan.price}</span>
                <Typography.Text type="secondary">USD / 7 days</Typography.Text>
              </Flex>
              <Typography.Paragraph>
                {plan.includedExtensions} extensions and {plan.includedUsMinutes} shared US calling
                minutes per account, every billing period.
              </Typography.Paragraph>
              <Typography.Text type="secondary">
                No signup fee. Choose your numbers and add only what your business needs.
              </Typography.Text>
              <Button type="primary" size="large" href="/signup">
                Get started
              </Button>
            </Flex>
          )}
        </Card>
        {catalog.data && <PriceList catalog={catalog.data} />}
      </Flex>
    </main>
  );
}
