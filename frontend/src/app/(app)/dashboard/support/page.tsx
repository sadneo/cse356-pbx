import { redirect } from "next/navigation";
import { PageControls } from "@/components/page-controls";
import {
  Badge,
  Card,
  EmptyState,
  PageHeader,
  Table,
  Td,
  Th,
  formatDateTime,
} from "@/components/ui";
import { isPlatformAdmin, requireTenantAuth } from "@/lib/auth/guard";
import { parseListPage } from "@/lib/pagination";
import { listOpenTicketsForPlatform } from "@/lib/v1/services/tickets";

export default async function SupportInboxPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; size?: string }>;
}) {
  const { user } = await requireTenantAuth();
  if (!isPlatformAdmin(user.email)) redirect("/dashboard");

  const list = parseListPage(await searchParams);
  const result = await listOpenTicketsForPlatform(list);
  const rows = result.rows;

  return (
    <>
      <PageHeader
        title="Open tickets"
        description="Every account's open tickets, newest first. Customers close them when the problem is gone."
      />
      <Card>
        {rows.length === 0 ? (
          <EmptyState>No open tickets.</EmptyState>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Account</Th>
                <Th>Subject</Th>
                <Th>Opened</Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((row) => (
                <tr key={row.id}>
                  <Td className="whitespace-nowrap">{row.accountName}</Td>
                  <Td>
                    <p className="font-medium text-slate-900">{row.subject}</p>
                    <p className="mt-1 whitespace-pre-wrap text-xs text-slate-600">
                      {row.description}
                    </p>
                  </Td>
                  <Td className="whitespace-nowrap">
                    <div className="flex items-center gap-2">
                      <Badge tone="amber">open</Badge>
                      {row.createdAt ? formatDateTime(new Date(row.createdAt), "UTC") : ""}
                    </div>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      <PageControls
        pathname="/dashboard/support"
        query={new URLSearchParams()}
        page={result.page}
        pageSize={result.pageSize}
        total={result.total}
        noun="tickets"
      />
    </>
  );
}
