import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Button, Popconfirm, Space, Table, Typography } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { api, orpc } from "../api.ts";
import { ErrorNotice, Page, useDialTargets, useGreetings } from "../components.tsx";
import { useAppForm, useSubmission } from "../forms.tsx";

export const Route = createFileRoute("/_authenticated/call-features")({ component: CallFeatures });

type Feature = PublicApiOutputs["callFeatures"]["list"][number];
type Config = Feature["config"];

// Ring group members are a short text list of extension numbers: "101:20, 102:15".
const members = (text: string) =>
  text
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const [number = "", seconds = ""] = item.split(":").map((part) => part.trim());
      return { number, seconds: Number(seconds) };
    });

// Form field names cannot hold "*" or "#", so each keypad digit gets a plain key.
const digitFields = {
  "1": "digit_1",
  "2": "digit_2",
  "3": "digit_3",
  "4": "digit_4",
  "5": "digit_5",
  "6": "digit_6",
  "7": "digit_7",
  "8": "digit_8",
  "9": "digit_9",
  "0": "digit_0",
  "*": "digit_star",
  "#": "digit_hash",
} as const;
type Digit = keyof typeof digitFields;
// Keypad order; Object.keys would sort the numeric keys first.
const digits: Digit[] = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "*", "#"];
const digitField = (digit: Digit) => digitFields[digit];

function describe(config: Feature["config"], label: (value: string | null) => string): string {
  if (config.kind === "ring_group")
    return `${config.strategy === "simultaneous" ? "All at once" : "In order"}: ${config.members
      .map((member) => `${member.number} (${member.seconds}s)`)
      .join(", ")}; no answer: ${label(config.noAnswerDestination)}`;
  const entries = Object.entries(config.entries)
    .map(([digit, target]) => `${digit} -> ${label(target)}`)
    .join(", ");
  return `${entries || "No entries"}; timeout: ${label(config.timeoutDestination)}; invalid: ${label(config.invalidDestination)}; repeats: ${config.repeats}`;
}

function CallFeatures() {
  const { actor } = Route.useRouteContext();
  const queryClient = useQueryClient();
  const features = useQuery(orpc.callFeatures.list.queryOptions({ input: {} }));
  const targets = useDialTargets();
  const [editing, setEditing] = useState<Feature | "new">();
  const { error, submit } = useSubmission();
  const remove = (feature: Feature) =>
    submit(async () => {
      await api.callFeatures.delete({ id: feature.id });
      await queryClient.invalidateQueries({ queryKey: orpc.callFeatures.key() });
    });
  return (
    <Page>
      <Typography.Title level={2}>Ring groups and IVR menus</Typography.Title>
      <Typography.Paragraph>
        A ring group or menu with a number can be dialed from any extension. Leave the number empty
        for a submenu that is reached only from another menu.
      </Typography.Paragraph>
      <ErrorNotice error={features.error ?? error} />
      <Table
        rowKey="id"
        pagination={false}
        loading={features.isPending}
        dataSource={features.data ?? []}
        locale={{ emptyText: features.isPending ? "Loading..." : "No ring groups or menus yet." }}
        columns={[
          {
            title: "Number",
            dataIndex: "number",
            render: (number: string | null) => number ?? "None",
          },
          { title: "Name", dataIndex: "name" },
          {
            title: "Type",
            key: "kind",
            render: (_, feature: Feature) =>
              feature.config.kind === "ring_group" ? "Ring group" : "IVR menu",
          },
          {
            title: "Routing",
            key: "routing",
            render: (_, feature: Feature) => describe(feature.config, targets.label),
          },
          ...(actor.role === "admin"
            ? [
                {
                  title: "Actions",
                  key: "actions",
                  render: (_: unknown, feature: Feature) => (
                    <Space>
                      <Button onClick={() => setEditing(feature)}>Edit</Button>
                      <Popconfirm
                        title={`Delete ${feature.name}?`}
                        okText="Delete"
                        onConfirm={() => remove(feature)}
                      >
                        <Button danger>Delete</Button>
                      </Popconfirm>
                    </Space>
                  ),
                },
              ]
            : []),
        ]}
      />
      {actor.role === "admin" &&
        (editing ? (
          <FeatureForm
            key={editing === "new" ? "new" : editing.id}
            feature={editing === "new" ? undefined : editing}
            onDone={() => setEditing(undefined)}
          />
        ) : (
          <Button type="primary" onClick={() => setEditing("new")}>
            Add ring group or menu
          </Button>
        ))}
    </Page>
  );
}

function FeatureForm({ feature, onDone }: { feature: Feature | undefined; onDone: () => void }) {
  const queryClient = useQueryClient();
  const targets = useDialTargets();
  const greetings = useGreetings("Tone");
  const { error, submit } = useSubmission();
  const config = feature?.config;
  const group = config?.kind === "ring_group" ? config : undefined;
  const menu = config?.kind === "ivr_menu" ? config : undefined;
  const form = useAppForm({
    defaultValues: {
      kind: config?.kind ?? "ring_group",
      number: feature?.number ?? "",
      name: feature?.name ?? "",
      strategy: group?.strategy ?? "simultaneous",
      members:
        group?.members.map((member) => `${member.number}:${member.seconds}`).join(", ") ?? "",
      noAnswerDestination: group?.noAnswerDestination ?? "",
      ...(Object.fromEntries(
        digits.map((digit) => [digitField(digit), menu?.entries[digit] ?? ""]),
      ) as Record<ReturnType<typeof digitField>, string>),
      timeoutSeconds: String(menu?.timeoutSeconds ?? 5),
      repeats: String(menu?.repeats ?? 2),
      timeoutDestination: menu?.timeoutDestination ?? "",
      invalidDestination: menu?.invalidDestination ?? "",
      greetingAssetId: menu?.greetingAssetId ?? "",
    },
    onSubmit: ({ value }) =>
      submit(async () => {
        const config: Config =
          value.kind === "ring_group"
            ? {
                kind: "ring_group",
                strategy: value.strategy === "sequential" ? "sequential" : "simultaneous",
                members: members(value.members),
                noAnswerDestination: value.noAnswerDestination || null,
              }
            : {
                kind: "ivr_menu",
                entries: Object.fromEntries(
                  digits
                    .map((digit) => [digit, value[digitField(digit)]] as const)
                    .filter(([, target]) => target),
                ),
                timeoutSeconds: Number(value.timeoutSeconds),
                repeats: Number(value.repeats),
                timeoutDestination: value.timeoutDestination || null,
                invalidDestination: value.invalidDestination || null,
                greetingAssetId: value.greetingAssetId || null,
              };
        const body = { number: value.number || null, name: value.name, config };
        if (feature) await api.callFeatures.update({ id: feature.id, ...body });
        else await api.callFeatures.create(body);
        await queryClient.invalidateQueries({ queryKey: orpc.callFeatures.key() });
        onDone();
      }),
  });
  // A feature cannot route to itself.
  const destinations = [
    { value: "", label: "Hang up" },
    ...targets.options.filter((option) => option.value !== feature?.id),
  ];
  return (
    <>
      <Typography.Title level={3}>
        {feature ? `Edit ${feature.name}` : "Add ring group or menu"}
      </Typography.Title>
      <ErrorNotice error={error ?? targets.error ?? greetings.error} />
      <form.AppForm>
        <form.Form submit="Save" pending="Saving...">
          <form.AppField name="kind">
            {(field) => (
              <field.Select
                label="Type"
                options={[
                  { value: "ring_group", label: "Ring group" },
                  { value: "ivr_menu", label: "IVR menu" },
                ]}
              />
            )}
          </form.AppField>
          <form.AppField name="number">
            {(field) => <field.Input label="Number (optional)" />}
          </form.AppField>
          <form.AppField name="name">
            {(field) => <field.Input label="Name" required />}
          </form.AppField>
          <form.Subscribe selector={(state) => state.values.kind}>
            {(kind) =>
              kind === "ring_group" ? (
                <>
                  <form.AppField name="strategy">
                    {(field) => (
                      <field.Select
                        label="Ring strategy"
                        options={[
                          { value: "simultaneous", label: "All at once" },
                          { value: "sequential", label: "In order" },
                        ]}
                      />
                    )}
                  </form.AppField>
                  <form.AppField name="members">
                    {(field) => (
                      <field.Input label="Members as number:seconds, comma separated (101:20, 102:15)" />
                    )}
                  </form.AppField>
                  <form.AppField name="noAnswerDestination">
                    {(field) => <field.Select label="When nobody answers" options={destinations} />}
                  </form.AppField>
                </>
              ) : (
                <>
                  <form.AppField name="greetingAssetId">
                    {(field) => <field.Select label="Greeting" options={greetings.options} />}
                  </form.AppField>
                  {digits.map((digit) => (
                    <form.AppField key={digit} name={digitField(digit)}>
                      {(field) => (
                        <field.Select
                          label={`Digit ${digit}`}
                          options={[{ value: "", label: "Not used" }, ...destinations.slice(1)]}
                        />
                      )}
                    </form.AppField>
                  ))}
                  <form.AppField name="timeoutSeconds">
                    {(field) => <field.Input label="Seconds to wait for a digit" type="number" />}
                  </form.AppField>
                  <form.AppField name="repeats">
                    {(field) => <field.Input label="Menu repeats" type="number" />}
                  </form.AppField>
                  <form.AppField name="timeoutDestination">
                    {(field) => (
                      <field.Select label="When no digit is pressed" options={destinations} />
                    )}
                  </form.AppField>
                  <form.AppField name="invalidDestination">
                    {(field) => (
                      <field.Select label="After invalid digits" options={destinations} />
                    )}
                  </form.AppField>
                </>
              )
            }
          </form.Subscribe>
        </form.Form>
      </form.AppForm>
      <Button onClick={onDone}>Cancel</Button>
    </>
  );
}
