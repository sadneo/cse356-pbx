import { createRootRouteWithContext, Link, Outlet } from "@tanstack/react-router";
import type { QueryClient } from "@tanstack/react-query";
import { Button, Result } from "antd";
import { ErrorNotice } from "../components.tsx";

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: Outlet,
  errorComponent: ({ error, reset }) => (
    <Result
      status="error"
      title={<ErrorNotice error={error} />}
      extra={<Button onClick={reset}>Try again</Button>}
    />
  ),
  notFoundComponent: () => (
    <Result
      status="404"
      title={<h2>Page not found</h2>}
      extra={<Link to="/">Go to dashboard</Link>}
    />
  ),
});
