import { useMutation } from "@tanstack/react-query";
import {
  createFileRoute,
  Link,
  Outlet,
  redirect,
  useLocation,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
import { Button, Col, Layout, Menu, Row } from "antd";
import { clearSession, orpc, unauthorized } from "../api.ts";
import { ErrorNotice } from "../components.tsx";
import { Softphone } from "../softphone.tsx";

export const Route = createFileRoute("/_authenticated")({
  beforeLoad: async ({ context }) => {
    try {
      const actor = await context.queryClient.fetchQuery(
        orpc.auth.me.queryOptions({ input: {}, staleTime: 0 }),
      );
      return { actor };
    } catch (error) {
      if (!unauthorized(error)) throw error;
      await clearSession();
      throw redirect({ to: "/login" });
    }
  },
  component: Authenticated,
});

function Authenticated() {
  const { actor } = Route.useRouteContext();
  const pathname = useLocation({ select: (location) => location.pathname });
  const navigate = useNavigate();
  const router = useRouter();
  const logout = useMutation(
    orpc.auth.logout.mutationOptions({
      onSuccess: async () => {
        await clearSession();
        router.clearCache();
        await navigate({ to: "/login", replace: true });
      },
    }),
  );
  const items = [
    { key: "/", label: <Link to="/">Dashboard</Link> },
    { key: "/extensions", label: <Link to="/extensions">Extensions</Link> },
    { key: "/billing", label: <Link to="/billing">Billing</Link> },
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
          <Menu theme="dark" mode="horizontal" selectedKeys={[pathname]} items={items} />
        </nav>
        <span className="actor">
          {actor.name} ({actor.role})
        </span>
        <Button disabled={logout.isPending} onClick={() => logout.mutate({})}>
          Log out
        </Button>
      </Layout.Header>
      <Layout.Content className="content">
        <ErrorNotice error={logout.error} />
        <Row gutter={[24, 24]}>
          <Col xs={24} xl={16}>
            <Outlet />
          </Col>
          <Col xs={24} xl={8}>
            {/* Stays mounted across child routes; unmounting it ends calls. */}
            <Softphone key={actor.userId} />
          </Col>
        </Row>
      </Layout.Content>
    </Layout>
  );
}
