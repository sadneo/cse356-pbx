import { createRouter } from "@tanstack/react-router";
import { queryClient } from "./api.ts";
import { routeTree } from "./routeTree.gen.ts";

export const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: "intent",
  defaultPreloadStaleTime: 0,
  defaultPendingComponent: () => "Loading...",
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
