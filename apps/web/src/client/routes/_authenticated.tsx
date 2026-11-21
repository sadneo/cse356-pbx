import { useMutation, useQuery } from "@tanstack/react-query";
import {
  createFileRoute,
  Link,
  Outlet,
  redirect,
  useLocation,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { Alert, Button, Col, Layout, Menu, Row } from "antd";
import { clearSession, orpc, unauthorized } from "../api.ts";
import { ErrorNotice } from "../components.tsx";
import { Softphone } from "../softphone.tsx";

export const Route = createFileRoute("/_authenticated")({
  beforeLoad: async ({ context, location }) => {
    let actor;
    try {
      actor = await context.queryClient.fetchQuery(
        orpc.auth.me.queryOptions({ input: {}, staleTime: 0 }),
      );
    } catch (error) {
      if (!unauthorized(error)) throw error;
      await clearSession();
      throw redirect({ to: "/login" });
    }
    if (location.pathname !== "/support") {
      const account = await context.queryClient.fetchQuery(
        orpc.account.queryOptions({ input: {}, staleTime: 0 }),
      );
      if (account.status === "pending" && location.pathname !== "/billing")
        throw redirect({ to: "/billing", replace: true });
    }
    return { actor };
  },
  component: Authenticated,
});

function Authenticated() {
  const { actor } = Route.useRouteContext();
  const pathname = useLocation({ select: (location) => location.pathname });
  const navigate = useNavigate();
  const router = useRouter();
  // Shares the Billing page's cache entry, so a confirmed payment unlocks the shell in place.
  const pending = useQuery(orpc.account.queryOptions({ input: {} })).data?.status === "pending";
  const logout = useMutation(
    orpc.auth.logout.mutationOptions({
      onSuccess: async () => {
        await clearSession();
        router.clearCache();
        // Ending a read-only view returns to the operator console, whose session is separate.
        await navigate({ to: actor.readOnly ? "/operator/businesses" : "/login", replace: true });
      },
    }),
  );
  const items = [
    { key: "/", label: <Link to="/">Dashboard</Link> },
    { key: "/extensions", label: <Link to="/extensions">Extensions</Link> },
    { key: "/call-features", label: <Link to="/call-features">Call routing</Link> },
    { key: "/voicemail", label: <Link to="/voicemail">Voicemail</Link> },
    { key: "/numbers", label: <Link to="/numbers">Phone numbers</Link> },
    { key: "/billing", label: <Link to="/billing">Billing</Link> },
    { key: "/support", label: <Link to="/support">Support</Link> },
    ...(actor.role === "admin"
      ? [{ key: "/members", label: <Link to="/members">Members</Link> }]
      : []),
    {
      key: "/calls",
      label: (
        <Link to="/calls" search={{ q: "" }}>
          Call history
        </Link>
      ),
    },
  ];
  return (
    <Layout className="shell">
      <Layout.Header className="header">
        <h1 className="brand">PBX</h1>
        <nav aria-label="Main navigation">
          <Menu
            theme="dark"
            mode="horizontal"
            selectedKeys={[
              items.find((item) => item.key !== "/" && pathname.startsWith(item.key))?.key ??
                pathname,
            ]}
            items={
              pending
                ? items.filter((item) => item.key === "/billing" || item.key === "/support")
                : items
            }
          />
        </nav>
        <span className="actor">
          {actor.name} ({actor.role})
        </span>
        <Button disabled={logout.isPending} onClick={() => logout.mutate({})}>
          {actor.readOnly ? "Exit view" : "Log out"}
        </Button>
      </Layout.Header>
      <Layout.Content className="content">
        {actor.readOnly && (
          <Alert
            type="warning"
            showIcon
            title="Read-only operator view. Changes are disabled; exit the view to return to the operator console."
          />
        )}
        <ErrorNotice error={logout.error} />
        {pending || actor.readOnly ? (
          <Outlet />
        ) : (
          <Row gutter={[24, 24]}>
            <Col xs={24} xl={16}>
              <Outlet />
            </Col>
            <Col xs={24} xl={8}>
              {/* Stays mounted across child routes; unmounting it ends calls. */}
              <Softphone key={actor.userId} />
            </Col>
          </Row>
        )}
      </Layout.Content>
    </Layout>
  );
}
