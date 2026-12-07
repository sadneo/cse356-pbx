import { Alert } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";

export function FlashSaleNotice({ catalog }: { catalog: PublicApiOutputs["catalog"] | undefined }) {
  const sale = catalog?.flashSale;
  if (!sale) return null;
  const off = Math.round((1 - Number(sale.multiplier)) * 100);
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
        sale.active
          ? `Flash sale: ${off}% off first-period purchases and calls`
          : `Scheduled flash sale: ${off}% off`
      }
      description={[
        sale.windows
          .map(
            (window) =>
              `${window.days.map((day) => ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][day - 1]).join(", ")} ${window.start}-${window.end}`,
          )
          .join("; ") + " (New York time).",
        sale.active
          ? `${change ? `Sale ends ${change}.` : "This sale has no scheduled end."} Purchases made during this sale pay the sale price through their current billing period. Plans renew at $${sale.regularPrices.plan.price} per 7 days; other products renew at the regular prices in the price list.`
          : `${change ? `Next sale starts ${change}.` : "No sale windows are scheduled."} Regular prices currently apply.`,
        "Calls starting during a sale use included minutes first and are rated at sale prices after that. Prepaid top-ups are not discounted.",
      ].join(" ")}
    />
  );
}
