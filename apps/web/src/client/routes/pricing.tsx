import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Button, Card, Flex, Typography } from "antd";
import { orpc } from "../api.ts";
import { ErrorNotice } from "../components.tsx";
import { PriceList } from "../prices.tsx";

export const Route = createFileRoute("/pricing")({ component: Pricing });

function Pricing() {
  const catalog = useQuery(orpc.catalog.queryOptions({ input: {}, refetchInterval: 15_000 }));
  const plan = catalog.data?.plan;
  return (
    <main className="content pricing">
      <Flex vertical gap="large">
        <Flex justify="space-between" align="center" wrap gap="middle">
          <Typography.Text strong>cattle-not-pets PBX</Typography.Text>
          <Link to="/login">Log in</Link>
        </Flex>
        <Typography.Title level={2}>Pricing</Typography.Title>
        <ErrorNotice error={catalog.error} />
        <Card loading={catalog.isPending} title="Plan">
          {plan && (
            <Flex vertical gap="middle" align="start">
              <Flex align="baseline" gap="small">
                <span className="price">${plan.price}</span>
                <Typography.Text type="secondary">
                  {catalog.data?.flashSale?.active
                    ? "USD for the first billing period"
                    : "USD / 7 days"}
                </Typography.Text>
              </Flex>
              <Typography.Paragraph>
                {plan.includedExtensions} extensions and {plan.includedUsMinutes} shared US minutes
                per billing period.
              </Typography.Paragraph>
              <Button type="primary" href="/signup">
                Sign up
              </Button>
            </Flex>
          )}
        </Card>
        {catalog.data && <PriceList catalog={catalog.data} />}
      </Flex>
    </main>
  );
}
