import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Card, Flex, Typography } from "antd";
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
 * Destinations a call can be sent to: extensions by number, ring groups and IVR menus by id (so
 * numberless features work and references survive renumbering).
 */
export function useDialTargets() {
  const extensions = useQuery(orpc.extensions.list.queryOptions({ input: {} }));
  const features = useQuery(orpc.callFeatures.list.queryOptions({ input: {} }));
  const options = [
    ...(extensions.data ?? []).map((e) => ({
      value: e.number,
      label: `${e.number} - ${e.displayName}`,
    })),
    ...(features.data ?? []).map((f) => ({
      value: f.id,
      label: `${f.number ?? "No number"} - ${f.name} (${f.config.kind === "ring_group" ? "ring group" : "IVR menu"})`,
    })),
  ].sort((a, b) => a.label.localeCompare(b.label));
  const label = (value: string | null) =>
    value === null ? "hang up" : (options.find((option) => option.value === value)?.label ?? value);
  return { options, label, error: extensions.error ?? features.error };
}
