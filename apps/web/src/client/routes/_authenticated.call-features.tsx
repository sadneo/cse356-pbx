import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Button, Popconfirm, Space, Table, Typography } from "antd";
import { type PublicApiOutputs, weekdays } from "@pbx/contracts/api";
import { api, orpc } from "../api.ts";
import { ErrorNotice, featureKinds, Page, useDialTargets, useGreetings } from "../components.tsx";
import { type TimeRange, useAppForm, useSubmission } from "../forms.tsx";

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

type Weekday = (typeof weekdays)[number];
const dayNames: Record<Weekday, string> = {
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
  sun: "Sunday",
};
const hoursField = (day: Weekday) => `hours_${day}` as const;
type Hours = Extract<Config, { kind: "schedule" }>["hours"];
const dayHours = (hours: Hours, day: Weekday): TimeRange[] =>
  hours.filter((interval) => interval.day === day).map(({ open, close }) => ({ open, close }));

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

const menuLabel = (value: string | null, label: (value: string | null) => string) =>
  value === "repeat" ? "repeat menu" : label(value);

function describe(config: Feature["config"], label: (value: string | null) => string): string {
  if (config.kind === "schedule") {
    const open = weekdays
      .map((day) => [day, dayHours(config.hours, day)] as const)
      .filter(([, ranges]) => ranges.length)
      .map(
        ([day, ranges]) =>
          `${dayNames[day].slice(0, 3)} ${ranges.map((range) => `${range.open}-${range.close}`).join(", ")}`,
      )
      .join("; ");
    return `${open || "Always closed"}; open: ${label(config.openDestination)}; closed: ${label(config.closedDestination)}`;
  }
  if (config.kind === "ring_group")
    return `${config.strategy === "simultaneous" ? "All at once" : "In order"}: ${config.members
      .map((member) => `${member.number} (${member.seconds}s)`)
      .join(
        ", ",
      )}${config.timeoutSeconds ? `; at most ${config.timeoutSeconds}s` : ""}; no answer: ${label(config.noAnswerDestination)}`;
  const entries = Object.entries(config.entries)
    .map(([digit, target]) => `${digit} -> ${menuLabel(target, label)}`)
    .join(", ");
  return `${entries || "No entries"}; timeout: ${menuLabel(config.timeoutDestination, label)}; invalid: ${menuLabel(config.invalidDestination, label)}; repeats: ${config.repeats}`;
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
      <Typography.Title level={2}>Ring groups, menus, and business hours</Typography.Title>
      <Typography.Paragraph>
        Route a phone number to one of these on the Phone numbers page, or reach one from an
        extension's forwarding or another feature. Business hours follow your account's time zone.
      </Typography.Paragraph>
      <ErrorNotice error={features.error ?? error} />
      <Table
        rowKey="id"
        pagination={false}
        loading={features.isPending}
        dataSource={features.data ?? []}
        locale={{ emptyText: features.isPending ? "Loading..." : "No call features yet." }}
        columns={[
          { title: "Name", dataIndex: "name" },
          {
            title: "Type",
            key: "kind",
            render: (_, feature: Feature) => featureKinds[feature.config.kind],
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
            Add call feature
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
  const schedule = config?.kind === "schedule" ? config : undefined;
  const form = useAppForm({
    defaultValues: {
      kind: config?.kind ?? "ring_group",
      name: feature?.name ?? "",
      strategy: group?.strategy ?? "simultaneous",
      members:
        group?.members.map((member) => `${member.number}:${member.seconds}`).join(", ") ?? "",
      groupTimeout: group?.timeoutSeconds ? String(group.timeoutSeconds) : "",
      noAnswerDestination: group?.noAnswerDestination ?? "",
      ...(Object.fromEntries(
        digits.map((digit) => [digitField(digit), menu?.entries[digit] ?? ""]),
      ) as Record<ReturnType<typeof digitField>, string>),
      timeoutSeconds: String(menu?.timeoutSeconds ?? 5),
      repeats: String(menu?.repeats ?? 2),
      timeoutDestination: menu?.timeoutDestination ?? "",
      invalidDestination: menu?.invalidDestination ?? "",
      greetingAssetId: menu?.greetingAssetId ?? "",
      ...(Object.fromEntries(
        weekdays.map((day) => [hoursField(day), dayHours(schedule?.hours ?? [], day)]),
      ) as Record<ReturnType<typeof hoursField>, TimeRange[]>),
      openDestination: schedule?.openDestination ?? "",
      closedDestination: schedule?.closedDestination ?? "",
    },
    onSubmit: ({ value }) =>
      submit(async () => {
        const config: Config =
          value.kind === "schedule"
            ? {
                kind: "schedule",
                hours: weekdays.flatMap((day) =>
                  value[hoursField(day)].map((range) => ({ day, ...range })),
                ),
                openDestination: value.openDestination || null,
                closedDestination: value.closedDestination || null,
              }
            : value.kind === "ring_group"
              ? {
                  kind: "ring_group",
                  strategy: value.strategy === "sequential" ? "sequential" : "simultaneous",
                  members: members(value.members),
                  timeoutSeconds: value.groupTimeout ? Number(value.groupTimeout) : null,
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
        const body = { name: value.name, config };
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
  const menuDestinations = [...destinations, { value: "repeat", label: "Repeat the menu" }];
  return (
    <>
      <Typography.Title level={3}>
        {feature ? `Edit ${feature.name}` : "Add call feature"}
      </Typography.Title>
      <ErrorNotice error={error ?? targets.error ?? greetings.error} />
      <form.AppForm>
        <form.Form submit="Save" pending="Saving...">
          <form.AppField name="kind">
            {(field) => (
              <field.Select
                label="Type"
                options={Object.entries(featureKinds).map(([value, label]) => ({ value, label }))}
              />
            )}
          </form.AppField>
          <form.AppField name="name">
            {(field) => <field.Input label="Name" required />}
          </form.AppField>
          <form.Subscribe selector={(state) => state.values.kind}>
            {(kind) =>
              kind === "schedule" ? (
                <>
                  {weekdays.map((day) => (
                    <form.AppField key={day} name={hoursField(day)}>
                      {(field) => <field.TimeRanges label={`${dayNames[day]} open hours`} />}
                    </form.AppField>
                  ))}
                  <form.AppField name="openDestination">
                    {(field) => (
                      <field.Destination label="During open hours" options={destinations} />
                    )}
                  </form.AppField>
                  <form.AppField name="closedDestination">
                    {(field) => <field.Destination label="When closed" options={destinations} />}
                  </form.AppField>
                </>
              ) : kind === "ring_group" ? (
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
                  <form.AppField name="groupTimeout">
                    {(field) => (
                      <field.Input
                        label="Seconds the whole group rings (empty: each member's full time)"
                        type="number"
                      />
                    )}
                  </form.AppField>
                  <form.AppField name="noAnswerDestination">
                    {(field) => (
                      <field.Destination label="When nobody answers" options={destinations} />
                    )}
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
                        <field.Destination
                          label={`Digit ${digit}`}
                          options={[{ value: "", label: "Not used" }, ...menuDestinations.slice(1)]}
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
                      <field.Destination
                        label="When no digit is pressed"
                        options={menuDestinations}
                      />
                    )}
                  </form.AppField>
                  <form.AppField name="invalidDestination">
                    {(field) => (
                      <field.Destination label="After invalid digits" options={menuDestinations} />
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
