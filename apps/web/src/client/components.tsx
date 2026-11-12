import type { ReactNode } from "react";
import { Alert, Card, Flex, Typography } from "antd";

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
