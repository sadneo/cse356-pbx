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
        sale.windows
          .map(
            (window) =>
              `${window.days.map((day) => ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][day - 1]).join(", ")} ${window.start}-${window.end}`,
          )
          .join("; ") + " (New York time).",
        sale.active
          ? `${change ? `Sale ends ${change}.` : "This sale has no scheduled end."} Purchases priced during this sale are free through their current billing period. The current regular plan price is $${sale.regularPrices.plan.price} per 7 days. Renewals use the regular prices effective when each period starts.`
          : `${change ? `Next sale starts ${change}.` : "No sale windows are scheduled."} Regular prices currently apply.`,
        "A registered card is required. US calls starting during a sale use included minutes first; excess usage is free during the sale.",
      ].join(" ")}
    />
  );
}
