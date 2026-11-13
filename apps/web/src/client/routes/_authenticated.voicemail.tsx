import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Button, Flex, Select, Space, Table, Tabs, Tag, Typography } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { api, orpc } from "../api.ts";
import { ErrorNotice, Page } from "../components.tsx";
import { useSubmission } from "../forms.tsx";
import { seconds } from "../media.ts";

export const Route = createFileRoute("/_authenticated/voicemail")({ component: Voicemail });

type Mailbox = PublicApiOutputs["mailboxes"]["list"][number];

function Voicemail() {
  const mailboxes = useQuery(orpc.mailboxes.list.queryOptions({ input: {} }));
  const [selected, setSelected] = useState<string>();
  const mailbox = mailboxes.data?.find((box) => box.id === selected) ?? mailboxes.data?.[0];
  return (
    <Page>
      <Typography.Title level={2}>Voicemail</Typography.Title>
      <ErrorNotice error={mailboxes.error} />
      {mailboxes.data?.length === 0 && (
        <Typography.Paragraph>
          No voicemail boxes. Each extension assigned to you has one.
        </Typography.Paragraph>
      )}
      {mailbox && (
        <>
          <Select
            aria-label="Mailbox"
            virtual={false}
            value={mailbox.id}
            onChange={setSelected}
            options={(mailboxes.data ?? []).map((box) => ({
              value: box.id,
              label: `${box.extensionNumber} ${box.displayName} (${box.newCount} new, ${box.savedCount} saved)`,
            }))}
          />
          <Greeting mailbox={mailbox} />
          <Tabs
            items={(["new", "saved"] as const).map((folder) => ({
              key: folder,
              label: folder === "new" ? "New" : "Saved",
              children: <Messages mailboxId={mailbox.id} folder={folder} />,
            }))}
          />
        </>
      )}
    </Page>
  );
}

function Greeting({ mailbox }: { mailbox: Mailbox }) {
  const queryClient = useQueryClient();
  // shortcut: lists the newest 100 greetings; add paging when businesses keep more.
  const greetings = useQuery(orpc.audioAssets.list.queryOptions({ input: { limit: 100 } }));
  const { error, submit } = useSubmission();
  return (
    <Flex vertical gap="small">
      <ErrorNotice error={error ?? greetings.error} />
      <Typography.Text>Greeting callers hear</Typography.Text>
      <Select
        aria-label="Greeting"
        virtual={false}
        disabled={!greetings.isSuccess}
        value={mailbox.greetingAssetId ?? ""}
        onChange={(value: string) =>
          void submit(async () => {
            await api.mailboxes.update({ id: mailbox.id, greetingAssetId: value || null });
            await queryClient.invalidateQueries({ queryKey: orpc.mailboxes.key() });
          })
        }
        options={[
          { value: "", label: "Default prompt" },
          ...(greetings.data?.items ?? []).map((greeting) => ({
            value: greeting.id,
            label:
              greeting.name ?? `Greeting from ${new Date(greeting.createdAt).toLocaleString()}`,
          })),
        ]}
      />
    </Flex>
  );
}

function Messages({ mailboxId, folder }: { mailboxId: string; folder: "new" | "saved" }) {
  const queryClient = useQueryClient();
  // shortcut: shows the newest 100 messages; add paging when mailboxes grow larger.
  const messages = useQuery(
    orpc.mailboxes.messages.queryOptions({ input: { id: mailboxId, folder, limit: 100 } }),
  );
  const { error, submit } = useSubmission();
  const change = (work: () => Promise<unknown>) =>
    void submit(async () => {
      await work();
      await queryClient.invalidateQueries({ queryKey: orpc.mailboxes.key() });
    });
  return (
    <>
      <ErrorNotice error={error ?? messages.error} />
      <Table
        rowKey="id"
        pagination={false}
        loading={messages.isPending}
        dataSource={messages.data?.items ?? []}
        locale={{ emptyText: messages.isPending ? "Loading messages..." : "No messages." }}
        columns={[
          {
            title: "Received",
            dataIndex: "receivedAt",
            render: (receivedAt: string) => new Date(receivedAt).toLocaleString(),
          },
          { title: "Caller", dataIndex: "caller" },
          { title: "Length", dataIndex: "durationMs", render: seconds },
          {
            title: "Status",
            dataIndex: "heard",
            render: (heard: boolean) =>
              heard ? <Tag>Heard</Tag> : <Tag color="blue">Unheard</Tag>,
          },
          {
            title: "Message",
            key: "actions",
            render: (_, message) => (
              <Space wrap>
                <audio
                  controls
                  preload="none"
                  aria-label={`Voicemail from ${message.caller}`}
                  src={`/api/v1/voicemail-messages/${message.id}/content`}
                  onPlay={() =>
                    !message.heard &&
                    change(() => api.voicemailMessages.update({ id: message.id, heard: true }))
                  }
                />
                <Button
                  onClick={() =>
                    change(() =>
                      api.voicemailMessages.update({
                        id: message.id,
                        folder: folder === "new" ? "saved" : "new",
                      }),
                    )
                  }
                >
                  {folder === "new" ? "Save" : "Move to new"}
                </Button>
                <Button
                  danger
                  onClick={() => change(() => api.voicemailMessages.delete({ id: message.id }))}
                >
                  Delete
                </Button>
              </Space>
            ),
          },
        ]}
      />
    </>
  );
}
