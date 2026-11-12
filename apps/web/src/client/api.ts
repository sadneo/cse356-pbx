import { createORPCClient, ORPCError } from "@orpc/client";
import type { ContractRouterClient } from "@orpc/contract";
import type { JsonifiedClient } from "@orpc/openapi-client";
import { OpenAPILink } from "@orpc/openapi-client/fetch";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { QueryClient } from "@tanstack/react-query";
import { publicApi } from "@pbx/contracts/api";

export const api: JsonifiedClient<ContractRouterClient<typeof publicApi>> = createORPCClient(
  new OpenAPILink(publicApi, {
    url: new URL("/api/v1", window.location.origin).href,
    fetch: (request, init) => {
      const headers = new Headers(request.headers);
      // Path-only POSTs still require the JSON CSRF boundary.
      if (!["GET", "HEAD"].includes(request.method) && !headers.has("content-type"))
        headers.set("content-type", "application/json");
      return fetch(request, { ...init, headers, credentials: "same-origin", cache: "no-store" });
    },
  }),
);

export const orpc = createTanstackQueryUtils(api);
export const unauthorized = (error: unknown) => error instanceof ORPCError && error.status === 401;
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: (count, error) => !(error instanceof ORPCError && error.status < 500) && count < 1,
    },
    mutations: { retry: false },
  },
});

export async function clearSession() {
  await queryClient.cancelQueries();
  queryClient.clear();
}
