import { createFileRoute } from "@tanstack/react-router";
import { useForm } from "@tanstack/react-form";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { orpc } from "../api.ts";
import { ErrorNotice, Field } from "../components.tsx";

export const Route = createFileRoute("/_authenticated/calls")({
  validateSearch: z.object({ q: z.string().max(100).catch("") }),
  component: CallsPage,
});

function CallsPage() {
  const { q } = Route.useSearch();
  return <Calls key={q} q={q} />;
}

function Calls({ q }: { q: string }) {
  const navigate = Route.useNavigate();
  const calls = useQuery(orpc.calls.list.queryOptions({ input: { q } }));
  const form = useForm({
    defaultValues: { q },
    validators: { onSubmit: z.object({ q: z.string().max(100) }) },
    onSubmit: async ({ value }) => {
      await navigate({ search: value });
    },
  });
  return (
    <section>
      <h2>Call history</h2>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void form.handleSubmit();
        }}
      >
        <form.Field name="q">
          {(field) => (
            <Field label="Phone number" errors={field.state.meta.errors}>
              <input
                name="q"
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={(event) => field.handleChange(event.target.value)}
              />
            </Field>
          )}
        </form.Field>
        <button>Search</button>
      </form>
      <button onClick={() => void calls.refetch()} disabled={calls.isFetching}>
        Refresh calls
      </button>
      <ErrorNotice error={calls.error} />
      {calls.isPending ? (
        <p>Loading calls…</p>
      ) : calls.data?.items.length === 0 ? (
        <p>No calls found.</p>
      ) : (
        <ul>
          {calls.data?.items.map((call) => (
            <li key={call.id}>
              {new Date(call.endedAt).toLocaleString()} {call.caller} → {call.callee}:{" "}
              {call.outcome}, {call.answeredSeconds}s
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
