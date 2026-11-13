import { useRouter } from "@tanstack/react-router";
import { clearSession } from "./api.ts";
import { useSubmission } from "./forms.tsx";

export function useAuthentication() {
  const router = useRouter();
  const { error, submit } = useSubmission();
  return {
    error,
    authenticate: (
      work: () => Promise<unknown>,
      reset: () => void,
      to: "/" | "/billing" | "/operator/support" = "/",
    ) =>
      submit(async () => {
        // Discard session tokens; only HttpOnly cookies survive authentication.
        await work();
        reset();
        await clearSession();
        router.clearCache();
        await router.navigate({ to, replace: true });
      }),
  };
}
