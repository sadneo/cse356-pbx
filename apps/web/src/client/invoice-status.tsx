import { Tag } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";

type Status = PublicApiOutputs["invoices"]["get"]["invoice"]["status"];

const tags: Record<Status, { color: string; label: string }> = {
  open: { color: "red", label: "Unpaid" },
  deferred: { color: "blue", label: "Added to next invoice" },
  paid: { color: "green", label: "Paid" },
  carried_forward: { color: "blue", label: "Moved to another invoice" },
  credited: { color: "purple", label: "Credited" },
  void: { color: "default", label: "Void" },
};

export function InvoiceStatus({ status }: { status: Status }) {
  return <Tag color={tags[status].color}>{tags[status].label}</Tag>;
}
