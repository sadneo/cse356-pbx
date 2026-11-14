import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Card, Flex, Typography } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { orpc } from "./api.ts";

export function ErrorNotice({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <Alert
      type="error"
      showIcon
      title={error instanceof Error ? error.message : "Operation failed"}
    />
  );
}

export function Page({ children }: { children: ReactNode }) {
  return (
    <Card>
      <Flex vertical gap="middle">
        {children}
      </Flex>
    </Card>
  );
}

export function AuthPage({ children }: { children: ReactNode }) {
  return (
    <main className="auth">
      <Page>
        <Typography.Title className="brand">PBX</Typography.Title>
        {children}
      </Page>
    </main>
  );
}

/**
 * Destinations a call can be sent to: extensions and their voicemail boxes by number, ring groups
 * and IVR menus by id (so numberless features work and references survive renumbering).
 */
export const featureKinds = {
  ring_group: "Ring group",
  ivr_menu: "IVR menu",
  schedule: "Business hours",
} as const satisfies Record<
  PublicApiOutputs["callFeatures"]["list"][number]["config"]["kind"],
  string
>;

export function useDialTargets() {
  const extensions = useQuery(orpc.extensions.list.queryOptions({ input: {} }));
  const features = useQuery(orpc.callFeatures.list.queryOptions({ input: {} }));
  const options = [
    ...(extensions.data ?? []).flatMap((e) => [
      { value: e.number, label: `${e.number} - ${e.displayName}` },
      { value: `vm:${e.number}`, label: `${e.number} - ${e.displayName} (voicemail)` },
    ]),
    ...(features.data ?? []).map((f) => ({
      value: f.id,
      label: `${f.name} (${featureKinds[f.config.kind].toLowerCase()})`,
    })),
  ].sort((a, b) => a.label.localeCompare(b.label));
  const label = (value: string | null) =>
    value === null ? "hang up" : (options.find((option) => option.value === value)?.label ?? value);
  return { options, label, error: extensions.error ?? features.error };
}

/** Uploaded greetings as select options; the empty value means the default prompt. */
export function useGreetings(fallback: string) {
  const greetings = useQuery(orpc.audioAssets.list.queryOptions({ input: { limit: 100 } }));
  const options = [
    { value: "", label: fallback },
    ...(greetings.data?.items ?? []).map((g) => ({
      value: g.id,
      label: `${g.name ?? "Untitled"} (${seconds(g.durationMs)})`,
    })),
  ];
  return { options, error: greetings.error };
}

export const seconds = (ms: number) => `${Math.round(ms / 1000)}s`;
