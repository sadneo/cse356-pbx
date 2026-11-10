import { useMutation } from "@tanstack/react-query";
import {
  createFileRoute,
  Link,
  Outlet,
  redirect,
  useNavigate,
  useRouter,
} from "@tanstack/react-router";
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
  return (
    <>
      <header>
        <p>
          {actor.name} ({actor.role})
        </p>
        <button disabled={logout.isPending} onClick={() => logout.mutate({})}>
          Log out
        </button>
      </header>
      <nav aria-label="Main navigation">
        <Link to="/">Dashboard</Link> <Link to="/extensions">Extensions</Link>{" "}
        {actor.role === "admin" && (
          <>
            <Link to="/members">Members</Link>{" "}
          </>
        )}
        <Link to="/calls" search={{ q: "" }}>
          Call history
        </Link>
      </nav>
      <ErrorNotice error={logout.error} />
      <Softphone key={actor.userId} />
      <Outlet />
    </>
  );
}
