import type { ReactNode } from "react";
import { useMutation, type QueryClient } from "@tanstack/react-query";
import { Link, redirect, useNavigate, useRouter } from "@tanstack/react-router";
import { Button, Flex, Layout, Typography } from "antd";
import { clearSession, orpc, unauthorized } from "./api.ts";
import { ErrorNotice, Page } from "./components.tsx";

export async function requireOperatorSession({
  context,
}: {
  context: { queryClient: QueryClient };
}) {
  try {
    await context.queryClient.fetchQuery(
      orpc.operator.auth.me.queryOptions({ input: {}, staleTime: 0 }),
    );
  } catch (error) {
    if (!unauthorized(error)) throw error;
    await clearSession();
    throw redirect({ to: "/login" });
  }
}

export function OperatorShell({ title, children }: { title: string; children: ReactNode }) {
  const router = useRouter();
  const navigate = useNavigate();
  const logout = useMutation(
    orpc.operator.auth.logout.mutationOptions({
      onSuccess: async () => {
        await clearSession();
        router.clearCache();
        await navigate({ to: "/login", replace: true });
      },
    }),
  );
  return (
    <Layout className="shell">
      <Layout.Content className="content">
        <Page>
          <Flex justify="space-between" align="center" wrap gap="small">
            <Typography.Title level={2}>{title}</Typography.Title>
            <Flex gap="middle" wrap align="center">
              <Link to="/operator/businesses">Businesses</Link>
              <Link to="/operator/support">Support tickets</Link>
              <Link to="/operator/pricing">Pricing</Link>
              <Button disabled={logout.isPending} onClick={() => logout.mutate({})}>
                Log out
              </Button>
            </Flex>
          </Flex>
          <ErrorNotice error={logout.error} />
          {children}
        </Page>
      </Layout.Content>
    </Layout>
  );
}

/** Opens the customer app as a read-only view of the business. */
export function ViewAccountButton({ businessId }: { businessId: string }) {
  const router = useRouter();
  const navigate = useNavigate();
  const view = useMutation(
    orpc.operator.businesses.view.mutationOptions({
      onSuccess: async () => {
        await clearSession();
        router.clearCache();
        await navigate({ to: "/" });
      },
    }),
  );
  return (
    <>
      <Button size="small" loading={view.isPending} onClick={() => view.mutate({ id: businessId })}>
        View account
      </Button>
      <ErrorNotice error={view.error} />
    </>
  );
}
