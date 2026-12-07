import { useState } from "react";
import { Card, Descriptions, Flex, Input, Table, Typography } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { FlashSaleNotice } from "./flash-sale.tsx";

export function PriceList({ catalog }: { catalog: PublicApiOutputs["catalog"] }) {
  const [query, setQuery] = useState("");
  const search = query.trim().toLowerCase().replace(/^\+/, "");
  const sale = catalog.flashSale;
  const recurring = (price: string, regular: string | undefined) =>
    sale?.active ? `$${price} this period; then $${regular} / 7 days` : `$${price}`;
  const destinations = catalog.destinations.filter(
    (row) =>
      !search || row.destination.toLowerCase().includes(search) || row.prefix.startsWith(search),
  );
  return (
    <Card title="Price list">
      <Flex vertical gap="middle">
        <FlashSaleNotice catalog={catalog} />
        <Typography.Text type="secondary">
          Recurring prices are per 7-day billing period and prorated when bought mid-period.{" "}
          {catalog.prepaid
            ? `Calls are prepaid: each account buys call credit at signup and again whenever its balance drops below $${catalog.prepaid.topUpBelow}, and calls are deducted from it as they end. Unused credit carries over.`
            : "Calls are billed after each period."}{" "}
          Call time is billed at least 30 seconds, then per started 6 seconds.
        </Typography.Text>
        <Descriptions
          column={1}
          size="small"
          bordered
          items={[
            {
              key: "extension",
              label: "Additional extension",
              children: recurring(catalog.extension, sale?.regularPrices.extension),
            },
            {
              key: "local",
              label: "Local number",
              children: recurring(catalog.phoneNumbers.local, sale?.regularPrices.localNumber),
            },
            {
              key: "tollFree",
              label: "Toll-free number",
              children: recurring(
                catalog.phoneNumbers.tollFree,
                sale?.regularPrices.tollFreeNumber,
              ),
            },
            {
              key: "intl",
              label: "International calling add-on",
              children: recurring(
                catalog.addOns.internationalCalling,
                sale?.regularPrices.internationalCalling,
              ),
            },
            {
              key: "recording",
              label: "Call recording add-on",
              children: recurring(catalog.addOns.callRecording, sale?.regularPrices.callRecording),
            },
            {
              key: "tollFreeIn",
              label: "Incoming toll-free calls",
              children: `$${catalog.usage.incomingTollFreePerMinute} / min`,
            },
            ...(catalog.prepaid
              ? [
                  {
                    key: "topUp",
                    label: "Prepaid call credit",
                    children: `$${catalog.prepaid.topUpPer10Extensions} per 10 extensions, rounded up`,
                  },
                ]
              : []),
          ]}
        />
        <Input.Search
          aria-label="Search destinations"
          placeholder="Search by country or prefix"
          allowClear
          onChange={(event) => setQuery(event.target.value)}
        />
        <Table
          rowKey="prefix"
          size="small"
          scroll={{ x: 600 }}
          dataSource={destinations}
          pagination={{ pageSize: 10, showSizeChanger: false }}
          columns={[
            { title: "Destination", dataIndex: "destination" },
            { title: "Prefix", dataIndex: "prefix", render: (prefix: string) => `+${prefix}` },
            {
              title: "Region",
              dataIndex: "region",
              render: (region: string) =>
                region === "us" ? "US" : "International (add-on required)",
            },
            {
              title: "Price per minute",
              dataIndex: "pricePerMinute",
              render: (price: string) => `$${price}`,
            },
          ]}
        />
      </Flex>
    </Card>
  );
}
