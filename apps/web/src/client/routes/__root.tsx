import { createRootRouteWithContext, Link, Outlet } from "@tanstack/react-router";
import type { QueryClient } from "@tanstack/react-query";
import { ErrorNotice } from "../components.tsx";

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: () => (
    <main>
      <h1>PBX</h1>
      <Outlet />
    </main>
  ),
  errorComponent: ({ error, reset }) => (
    <>
      <ErrorNotice error={error} />
      <button onClick={reset}>Try again</button>
    </>
  ),
  notFoundComponent: () => (
    <section>
      <h2>Page not found</h2>
      <Link to="/">Go to dashboard</Link>
    </section>
  ),
});
