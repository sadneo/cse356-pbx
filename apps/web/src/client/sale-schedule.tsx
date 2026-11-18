import { useState } from "react";
import { Button, Card, Flex, Input, Select, Switch, Typography } from "antd";
import { saleWindowsSchema, type PublicApiOutputs, type SaleWindows } from "@pbx/contracts/api";

type Prices = PublicApiOutputs["operatorBilling"]["prices"]["get"];

export function SaleSchedule({
  prices,
  saving,
  onSave,
}: {
  prices: Prices;
  saving: boolean;
  onSave: (enabled: boolean, windows: SaleWindows) => void;
}) {
  const [windows, setWindows] = useState(() => structuredClone(prices.flashSale.windows));
  const [enabled, setEnabled] = useState(prices.flashSale.enabled);
  const parsed = saleWindowsSchema.safeParse(windows);
  const changed =
    enabled !== prices.flashSale.enabled ||
    JSON.stringify(windows) !== JSON.stringify(prices.flashSale.windows);
  const edit = (index: number, update: Partial<SaleWindows[number]>) =>
    setWindows(
      windows.map((window, current) => (current === index ? { ...window, ...update } : window)),
    );
  return (
    <Card title="Scheduled flash sale">
      <Flex vertical gap="middle">
        <Flex gap="middle" align="center">
          <Switch
            aria-label="Enable scheduled flash sale"
            checked={enabled}
            onChange={setEnabled}
            disabled={saving}
          />
          <Typography.Text>
            {prices.flashSale.active ? "SALE ACTIVE: all prices $0" : "Regular prices active"}
          </Typography.Text>
        </Flex>
        <Typography.Paragraph>
          All times use America/New_York. Purchases are free for their first billing period.
          Renewals use the regular prices effective when each period starts. Free US calls use
          included minutes first. Split overnight sales at midnight using 24:00 as the first
          window's end.
        </Typography.Paragraph>
        {windows.map((window, index) => (
          <Flex key={index} gap="small" align="center" wrap>
            <Select
              mode="multiple"
              aria-label={`Sale days ${index + 1}`}
              style={{ minWidth: 260 }}
              value={window.days}
              disabled={saving}
              options={["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((label, day) => ({
                value: day + 1,
                label,
              }))}
              onChange={(days) => edit(index, { days })}
            />
            <Input
              aria-label={`Sale start ${index + 1}`}
              style={{ width: 90 }}
              placeholder="HH:mm"
              value={window.start}
              disabled={saving}
              onChange={(event) => edit(index, { start: event.target.value })}
            />
            <Input
              aria-label={`Sale end ${index + 1}`}
              style={{ width: 90 }}
              placeholder="HH:mm"
              value={window.end}
              disabled={saving}
              onChange={(event) => edit(index, { end: event.target.value })}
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
            Use weekdays and HH:mm times with the end later than the start.
          </Typography.Text>
        )}
        <Flex gap="small">
          <Button
            disabled={saving || windows.length >= 28}
            onClick={() =>
              setWindows([
                ...windows,
                { days: [1, 2, 3, 4, 5, 6, 7], start: "03:00", end: "07:00" },
              ])
            }
          >
            Add window
          </Button>
          <Button
            type="primary"
            loading={saving}
            disabled={!changed || !parsed.success}
            onClick={() => onSave(enabled, windows)}
          >
            Save sale schedule
          </Button>
        </Flex>
      </Flex>
    </Card>
  );
}
