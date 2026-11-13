import { useMutation } from "@tanstack/react-query";
import { createFileRoute, redirect, useNavigate, useRouter } from "@tanstack/react-router";
import { Button, Flex, Layout, Typography } from "antd";
import { clearSession, orpc, unauthorized } from "../api.ts";
import { ErrorNotice, Page } from "../components.tsx";
import { TicketList } from "../tickets.tsx";

export const Route = createFileRoute("/operator/support")({
  beforeLoad: async ({ context }) => {
    try {
      await context.queryClient.fetchQuery(
        orpc.operator.auth.me.queryOptions({ input: {}, staleTime: 0 }),
      );
    } catch (error) {
      if (!unauthorized(error)) throw error;
      await clearSession();
      throw redirect({ to: "/login" });
    }
  },
  component: OperatorSupport,
});

function OperatorSupport() {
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
          <Flex justify="space-between" align="center">
            <Typography.Title level={2}>Support tickets</Typography.Title>
            <Button disabled={logout.isPending} onClick={() => logout.mutate({})}>
              Log out
            </Button>
          </Flex>
          <ErrorNotice error={logout.error} />
          <TicketList operator />
        </Page>
      </Layout.Content>
    </Layout>
  );
}
