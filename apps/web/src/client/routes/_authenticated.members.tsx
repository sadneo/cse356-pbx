import { useState } from "react";
import { useForm } from "@tanstack/react-form";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";
import { api, orpc } from "../api.ts";
import { ErrorNotice, Field } from "../components.tsx";

export const Route = createFileRoute("/_authenticated/members")({
  beforeLoad: ({ context }) => {
    if (context.actor.role !== "admin") throw redirect({ to: "/" });
  },
  component: Members,
});
function Members() {
  const members = useQuery(orpc.users.list.queryOptions({ input: {} }));
  const queryClient = useQueryClient();
  const [error, setError] = useState<unknown>();
  const [created, setCreated] = useState(false);
  const form = useForm({
    defaultValues: { name: "", email: "", password: "" },
    validators: {
      onSubmit: z.object({
        name: z.string().min(1).max(200),
        email: z.email(),
        password: z.string().min(8).max(256),
      }),
    },
    onSubmit: async ({ value, formApi }) => {
      setError(undefined);
      setCreated(false);
      try {
        // Password-bearing variables must not be retained in a mutation cache.
        await api.users.create(value);
        formApi.reset();
        setCreated(true);
        await queryClient.invalidateQueries({ queryKey: orpc.users.key() });
      } catch (cause) {
        setError(cause);
      }
    },
  });
  return (
    <section>
      <h2>Members</h2>
      <ErrorNotice error={members.error} />
      {members.isPending ? (
        <p>Loading members…</p>
      ) : (
        <ul>
          {members.data?.map((member) => (
            <li key={member.id}>
              {member.name} ({member.email})
            </li>
          ))}
        </ul>
      )}
      <h3>Create member</h3>
      <ErrorNotice error={error} />
      {created && <p role="status">Member created.</p>}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void form.handleSubmit();
        }}
      >
        {(
          [
            { name: "name", label: "Name", type: "text", autoComplete: "name" },
            { name: "email", label: "Email", type: "email", autoComplete: "username" },
            {
              name: "password",
              label: "Initial password",
              type: "password",
              autoComplete: "new-password",
            },
          ] as const
        ).map(({ name, label, type, autoComplete }) => (
          <form.Field key={name} name={name}>
            {(field) => (
              <Field label={label} errors={field.state.meta.errors}>
                <input
                  name={name}
                  type={type}
                  autoComplete={autoComplete}
                  required
                  value={field.state.value}
                  onBlur={field.handleBlur}
                  onChange={(event) => field.handleChange(event.target.value)}
                />
              </Field>
            )}
          </form.Field>
        ))}
        <form.Subscribe selector={(state) => state.isSubmitting}>
          {(pending) => (
            <button disabled={pending}>{pending ? "Creating…" : "Create member"}</button>
          )}
        </form.Subscribe>
      </form>
    </section>
  );
}
