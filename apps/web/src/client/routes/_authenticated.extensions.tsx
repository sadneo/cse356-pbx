import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { api, orpc } from "../api.ts";
import { ErrorNotice } from "../components.tsx";
import { useAppForm, useSubmission } from "../forms.tsx";

export const Route = createFileRoute("/_authenticated/extensions")({ component: Extensions });

function Extensions() {
  const { actor } = Route.useRouteContext();
  const extensions = useQuery(orpc.extensions.list.queryOptions({ input: {} }));
  return (
    <section>
      <h2>Extensions</h2>
      <ErrorNotice error={extensions.error} />
      {extensions.isPending ? (
        <p>Loading extensions…</p>
      ) : extensions.data?.length === 0 ? (
        <p>No extensions yet.</p>
      ) : (
        <ul>
          {extensions.data?.map((extension) => (
            <li key={extension.id}>
              {extension.number} — {extension.displayName}
              {!extension.enabled && " (disabled)"}
            </li>
          ))}
        </ul>
      )}
      {actor.role === "admin" && <CreateExtension />}
    </section>
  );
}

function CreateExtension() {
  const queryClient = useQueryClient();
  const members = useQuery(orpc.users.list.queryOptions({ input: {} }));
  const { error, submit } = useSubmission();
  const [credentials, setCredentials] = useState<PublicApiOutputs["extensions"]["create"]>();
  const form = useAppForm({
    defaultValues: { number: "", displayName: "", assignedUserId: "" },
    validators: {
      onSubmit: z.object({
        number: z.string().regex(/^\d{2,8}$/, "Use 2-8 digits"),
        displayName: z.string().min(1).max(200),
        assignedUserId: z.union([z.literal(""), z.uuid()]),
      }),
    },
    onSubmit: ({ value, formApi }) =>
      submit(async () => {
        setCredentials(undefined);
        // The one-time SIP password lives only in this mounted component.
        setCredentials(
          await api.extensions.create({ ...value, assignedUserId: value.assignedUserId || null }),
        );
        formApi.reset();
        await queryClient.invalidateQueries({ queryKey: orpc.extensions.key() });
      }),
  });
  return (
    <>
      <h3>Create extension</h3>
      <ErrorNotice error={error ?? members.error} />
      <form.AppForm>
        <form.Form submit="Create extension" pending="Creating…">
          {(
            [
              { name: "number", label: "Number" },
              { name: "displayName", label: "Display name" },
            ] as const
          ).map(({ name, label }) => (
            <form.AppField key={name} name={name}>
              {(field) => <field.Input label={label} required />}
            </form.AppField>
          ))}
          <form.AppField name="assignedUserId">
            {(field) => (
              <field.Input as="select" label="Assign to" disabled={!members.isSuccess}>
                <option value="">Unassigned</option>
                {members.data?.map((member) => (
                  <option key={member.id} value={member.id}>
                    {member.name}
                  </option>
                ))}
              </field.Input>
            )}
          </form.AppField>
        </form.Form>
      </form.AppForm>
      {credentials && (
        <div>
          <p>
            Runtime provisioning is asynchronous. Save this password now; it will not be returned
            again.
          </p>
          <pre
            id="credentials"
            data-testid="extension-credentials"
          >{`Username: ${credentials.sipUsername}\nPassword: ${credentials.sipPassword}\nDomain: ${credentials.realm}`}</pre>
          <button onClick={() => setCredentials(undefined)}>Dismiss credentials</button>
        </div>
      )}
    </>
  );
}
