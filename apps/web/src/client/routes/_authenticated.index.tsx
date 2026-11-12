import { createFileRoute } from "@tanstack/react-router";
import { Typography } from "antd";
import { Page } from "../components.tsx";

export const Route = createFileRoute("/_authenticated/")({
  component: () => (
    <Page>
      <Typography.Title level={2}>Dashboard</Typography.Title>
      <Typography.Paragraph>
        Manage your business's extensions, members, and call history.
      </Typography.Paragraph>
    </Page>
  ),
});
