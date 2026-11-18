import { Alert } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";

export function FlashSaleNotice({ catalog }: { catalog: PublicApiOutputs["catalog"] | undefined }) {
  const sale = catalog?.flashSale;
  if (!sale) return null;
  const change =
    sale.nextChangeAt &&
    new Intl.DateTimeFormat("en-US", {
      timeZone: sale.timezone,
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(sale.nextChangeAt));
  return (
    <Alert
      type={sale.active ? "success" : "info"}
      showIcon
      title={
        sale.active ? "Flash sale: $0 first-period purchases and calls" : "Scheduled flash sale"
      }
      description={[
        "Daily 3-7 AM and Monday/Wednesday 3:30-4:50 PM, New York time.",
        sale.active
          ? `Sale ends ${change}. Purchases priced during this sale are free through their current billing period. Plans renew at $${sale.regularPrices.plan.price} per 7 days; other products renew at the regular prices in the price list.`
          : `Next sale starts ${change}. Regular prices currently apply.`,
        "A registered card is required. Calls starting during a sale are free and do not use included minutes.",
      ].join(" ")}
    />
  );
}
