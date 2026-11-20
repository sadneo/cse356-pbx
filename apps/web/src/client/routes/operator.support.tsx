import { createFileRoute } from "@tanstack/react-router";
import { OperatorShell, requireOperatorSession } from "../operator.tsx";
import { TicketList } from "../tickets.tsx";

export const Route = createFileRoute("/operator/support")({
  beforeLoad: requireOperatorSession,
  component: OperatorSupport,
});

function OperatorSupport() {
  return (
    <OperatorShell title="Support tickets">
      <TicketList operator />
    </OperatorShell>
  );
}
