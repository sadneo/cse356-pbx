import { ActionForm } from "@/components/action-form";
import { PageControls } from "@/components/page-controls";
import {
  Badge,
  Card,
  EmptyState,
  Field,
  PageHeader,
  Table,
  Td,
  Th,
  formatDateTime,
  inputClass,
  selectClass,
} from "@/components/ui";
import { canManage, requireTenantAuth } from "@/lib/auth/guard";
import { parseListPage } from "@/lib/pagination";
import { listUsers } from "@/lib/v1/services/accounts";
import { addUserAction } from "./actions";

function roleTone(role: string): "indigo" | "slate" {
  return role === "owner" ? "indigo" : "slate";
}

export default async function UsersPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; size?: string }>;
}) {
  const { tenant, role } = await requireTenantAuth();
  const manage = canManage(role);
  const list = parseListPage(await searchParams);
  const result = await listUsers(tenant.id, list);
  const rows = result.rows;

  return (
    <>
      <PageHeader
        title="Users"
        description="People who can log in to this business. Owners and admins can add admins and members."
      />
      <div className="space-y-6">
        <Card>
          {rows.length === 0 ? (
            <EmptyState>No users on this business.</EmptyState>
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>Name</Th>
                  <Th>Email</Th>
                  <Th>Role</Th>
                  <Th>Added</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((row) => (
                  <tr key={row.id}>
                    <Td className="font-medium text-slate-900">{row.name}</Td>
                    <Td>{row.email}</Td>
                    <Td>
                      <Badge tone={roleTone(row.role)}>{row.role}</Badge>
                    </Td>
                    <Td className="whitespace-nowrap">
                      {row.createdAt
                        ? formatDateTime(new Date(row.createdAt), tenant.timezone)
                        : ""}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>

        {manage ? (
          <Card
            title="Add a user"
            description="They sign in at the same login page with this email and password. Role cannot be owner."
          >
            <ActionForm
              action={addUserAction}
              submitLabel="Add user"
              pendingLabel="Adding…"
              resetOnSuccess
              className="max-w-lg"
            >
              <Field label="Name">
                <input name="name" required maxLength={80} className={inputClass} />
              </Field>
              <Field label="Email">
                <input name="email" type="email" required maxLength={254} className={inputClass} />
              </Field>
              <Field label="Password" hint="At least 10 characters. Shown only while you type it.">
                <input
                  name="password"
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={10}
                  maxLength={200}
                  className={inputClass}
                />
              </Field>
              <Field
                label="Role"
                hint="Members can view the dashboard. Admins can change this business."
              >
                <select name="role" defaultValue="member" className={selectClass}>
                  <option value="member">Member</option>
                  <option value="admin">Admin</option>
                </select>
              </Field>
            </ActionForm>
          </Card>
        ) : null}
      </div>
      <PageControls
        pathname="/dashboard/users"
        query={new URLSearchParams()}
        page={result.page}
        pageSize={result.pageSize}
        total={result.total}
        noun="users"
        labels="pages"
      />
    </>
  );
}
