import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { orpc } from "../api.ts";
import { ErrorNotice } from "../components.tsx";
import { useAppForm } from "../forms.tsx";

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
  const form = useAppForm({
    defaultValues: { q },
    validators: { onSubmit: z.object({ q: z.string().max(100) }) },
    onSubmit: async ({ value }) => {
      await navigate({ search: value });
    },
  });
  return (
    <section>
      <h2>Call history</h2>
      <form.AppForm>
        <form.Form submit="Search">
          <form.AppField name="q">{(field) => <field.Input label="Phone number" />}</form.AppField>
        </form.Form>
      </form.AppForm>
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
