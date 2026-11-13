import { useLocation, useNavigate } from "@tanstack/react-router";
import { Tabs, Typography } from "antd";

const tabs = [
  { key: "/billing", label: "Overview", admin: false },
  { key: "/billing/subscriptions", label: "Subscriptions", admin: true },
  { key: "/billing/invoices", label: "Invoices", admin: true },
  { key: "/billing/usage", label: "Usage", admin: true },
] as const;

export function BillingTabs({ admin, pending }: { admin: boolean; pending: boolean }) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const navigate = useNavigate();
  const items = tabs.filter((tab) => (!tab.admin || admin) && (!pending || !tab.admin));
  const active =
    [...items].reverse().find((tab) => pathname.startsWith(tab.key))?.key ?? "/billing";
  return (
    <div>
      <Typography.Title level={2}>Billing</Typography.Title>
      {items.length > 1 && (
        <Tabs
          activeKey={active}
          items={items.map(({ key, label }) => ({ key, label }))}
          onChange={(key) => void navigate({ to: key })}
        />
      )}
    </div>
  );
}
