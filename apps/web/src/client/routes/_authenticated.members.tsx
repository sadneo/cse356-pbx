import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";
import { api, orpc } from "../api.ts";
import { ErrorNotice } from "../components.tsx";
import { useAppForm, useSubmission } from "../forms.tsx";

export const Route = createFileRoute("/_authenticated/members")({
  beforeLoad: ({ context }) => {
    if (context.actor.role !== "admin") throw redirect({ to: "/" });
  },
  component: Members,
});
function Members() {
  const members = useQuery(orpc.users.list.queryOptions({ input: {} }));
  const queryClient = useQueryClient();
  const { error, submit } = useSubmission();
  const [created, setCreated] = useState(false);
  const form = useAppForm({
    defaultValues: { name: "", email: "", password: "" },
    validators: {
      onSubmit: z.object({
        name: z.string().min(1).max(200),
        email: z.email(),
        password: z.string().min(8).max(256),
      }),
    },
    onSubmit: ({ value, formApi }) =>
      submit(async () => {
        setCreated(false);
        // Password-bearing variables must not be retained in a mutation cache.
        await api.users.create(value);
        formApi.reset();
        setCreated(true);
        await queryClient.invalidateQueries({ queryKey: orpc.users.key() });
      }),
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
      <form.AppForm>
        <form.Form submit="Create member" pending="Creating…">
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
            <form.AppField key={name} name={name}>
              {(field) => (
                <field.Input label={label} type={type} autoComplete={autoComplete} required />
              )}
            </form.AppField>
          ))}
        </form.Form>
      </form.AppForm>
    </section>
  );
}
