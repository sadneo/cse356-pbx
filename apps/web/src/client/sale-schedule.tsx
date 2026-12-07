import { useState } from "react";
import { Button, Card, Flex, InputNumber, Select, Switch, Typography } from "antd";
import {
  saleWindowsSchema,
  type FlashSaleConfig,
  type PublicApiOutputs,
  type SaleWindows,
} from "@pbx/contracts/api";

type Prices = PublicApiOutputs["operatorBilling"]["prices"]["get"];

const nightly: SaleWindows = [{ days: [1, 2, 3, 4, 5, 6, 7], start: "02:30", end: "08:00" }];
const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
/** Half-hour steps; 24:00 is only an end. */
const times = Array.from({ length: 49 }, (_, step) => {
  const time = `${String(Math.floor(step / 2)).padStart(2, "0")}:${step % 2 ? "30" : "00"}`;
  return { value: time, label: time };
});

export function SaleSchedule({
  prices,
  saving,
  onSave,
}: {
  prices: Prices;
  saving: boolean;
  onSave: (flashSale: FlashSaleConfig) => void;
}) {
  const saved = prices.prices.flashSale ?? { enabled: false, multiplier: "0", windows: nightly };
  const [sale, setSale] = useState(() => structuredClone(saved));
  const { windows } = sale;
  const parsed = saleWindowsSchema.safeParse(windows);
  const changed = JSON.stringify(sale) !== JSON.stringify(saved);
  const setWindows = (next: SaleWindows) => setSale({ ...sale, windows: next });
  const edit = (index: number, update: Partial<SaleWindows[number]>) =>
    setWindows(
      windows.map((window, current) => (current === index ? { ...window, ...update } : window)),
    );
  const off = Math.round((1 - Number(sale.multiplier)) * 100);
  return (
    <Card title="Scheduled flash sale">
      <Flex vertical gap="middle">
        <Flex gap="middle" align="center" wrap>
          <Switch
            aria-label="Enable scheduled flash sale"
            checked={sale.enabled}
            onChange={(enabled) => setSale({ ...sale, enabled })}
            disabled={saving}
          />
          <InputNumber
            aria-label="Sale discount"
            min={0}
            max={100}
            precision={0}
            suffix="% off"
            value={off}
            disabled={saving}
            onChange={(value) =>
              setSale({ ...sale, multiplier: String((100 - (value ?? 0)) / 100) })
            }
          />
          <Typography.Text>
            {prices.flashSale.active ? "Sale prices active" : "Regular prices active"}
          </Typography.Text>
        </Flex>
        <Typography.Paragraph>
          All times use America/New_York. During a window every price except the prepaid top-up is
          discounted: purchases pay the sale price for their first billing period and renew at their
          regular price, and calls starting in the window are rated at sale prices. Split overnight
          sales at midnight, ending the first window at 24:00.
        </Typography.Paragraph>
        {windows.map((window, index) => (
          <Flex key={index} gap="small" align="center" wrap>
            <Select
              mode="multiple"
              aria-label={`Sale days ${index + 1}`}
              style={{ minWidth: 260 }}
              value={window.days}
              disabled={saving}
              options={days.map((label, day) => ({ value: day + 1, label }))}
              onChange={(selected) => edit(index, { days: selected })}
            />
            <Select
              aria-label={`Sale start ${index + 1}`}
              style={{ width: 100 }}
              value={window.start}
              disabled={saving}
              options={times.slice(0, -1)}
              onChange={(start) => edit(index, { start })}
            />
            <Select
              aria-label={`Sale end ${index + 1}`}
              style={{ width: 100 }}
              value={window.end}
              disabled={saving}
              options={times.slice(1)}
              onChange={(end) => edit(index, { end })}
            />
            <Button
              aria-label={`Remove sale window ${index + 1}`}
              disabled={saving}
              onClick={() => setWindows(windows.filter((_, current) => current !== index))}
            >
              Remove
            </Button>
          </Flex>
        ))}
        {!parsed.success && (
          <Typography.Text type="danger">
            Each window needs at least one day and an end later than its start.
          </Typography.Text>
        )}
        <Flex gap="small">
          <Button
            disabled={saving || windows.length >= 28}
            onClick={() => setWindows([...windows, ...nightly])}
          >
            Add window
          </Button>
          <Button
            type="primary"
            loading={saving}
            disabled={!changed || !parsed.success}
            onClick={() => onSave(sale)}
          >
            Save sale schedule
          </Button>
        </Flex>
      </Flex>
    </Card>
  );
}
