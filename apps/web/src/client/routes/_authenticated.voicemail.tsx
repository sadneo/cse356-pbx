import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Button, Popconfirm, Segmented, Select, Space, Table, Typography } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { api, orpc } from "../api.ts";
import { ErrorNotice, Page, seconds, useGreetings } from "../components.tsx";
import { useSubmission } from "../forms.tsx";
import { Greetings } from "../media.tsx";

export const Route = createFileRoute("/_authenticated/voicemail")({ component: Voicemail });

type Message = PublicApiOutputs["mailboxes"]["messages"]["items"][number];
type Folder = "new" | "saved";

function Voicemail() {
  const queryClient = useQueryClient();
  const mailboxes = useQuery(orpc.mailboxes.list.queryOptions({ input: {} }));
  const greetings = useGreetings("Default prompt");
  const [selected, setSelected] = useState<string>();
  const [folder, setFolder] = useState<Folder>("new");
  const mailbox = mailboxes.data?.find((box) => box.id === selected) ?? mailboxes.data?.[0];
  // shortcut: shows the newest 100 messages per folder; add paging if boxes grow larger.
  const messages = useQuery({
    ...orpc.mailboxes.messages.queryOptions({
      input: { id: mailbox?.id ?? "", folder, limit: 100 },
    }),
    enabled: mailbox !== undefined,
  });
  const { error, submit } = useSubmission();
  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.mailboxes.key() });
  const change = (work: () => Promise<unknown>) =>
    submit(async () => {
      await work();
      await refresh();
    });
  return (
    <Page>
      <Typography.Title level={2}>Voicemail</Typography.Title>
      <Typography.Paragraph>
        Dial *98 from your phone to hear messages there. Changes show in both places.
      </Typography.Paragraph>
      <ErrorNotice error={mailboxes.error ?? messages.error ?? greetings.error ?? error} />
      {mailboxes.data?.length === 0 && (
        <Typography.Paragraph>No voicemail boxes are assigned to you.</Typography.Paragraph>
      )}
      {mailbox && (
        <>
          <Space wrap>
            <Select
              aria-label="Mailbox"
              virtual={false}
              value={mailbox.id}
              onChange={setSelected}
              options={(mailboxes.data ?? []).map((box) => ({
                value: box.id,
                label: `${box.extensionNumber} - ${box.displayName} (${box.newCount} new)`,
              }))}
              style={{ minWidth: 260 }}
            />
            <Select
              aria-label="Greeting"
              virtual={false}
              value={mailbox.greetingAssetId ?? ""}
              onChange={(value: string) =>
                change(() =>
                  api.mailboxes.update({ id: mailbox.id, greetingAssetId: value || null }),
                )
              }
              options={greetings.options}
              style={{ minWidth: 220 }}
            />
          </Space>
          <Segmented<Folder>
            value={folder}
            onChange={setFolder}
            options={[
              { value: "new", label: `New (${mailbox.newCount})` },
              { value: "saved", label: `Saved (${mailbox.savedCount})` },
            ]}
          />
          <Table
            rowKey="id"
            pagination={false}
            loading={messages.isPending}
            dataSource={messages.data?.items ?? []}
            locale={{ emptyText: messages.isPending ? "Loading..." : "No messages." }}
            columns={[
              {
                title: "Received",
                dataIndex: "receivedAt",
                render: (at: string) => new Date(at).toLocaleString(),
              },
              { title: "From", dataIndex: "caller" },
              { title: "Length", dataIndex: "durationMs", render: seconds },
              {
                title: "Heard",
                dataIndex: "heard",
                render: (heard: boolean) => (heard ? "Yes" : "No"),
              },
              {
                title: "Play",
                key: "play",
                render: (_, message: Message) => (
                  <audio
                    controls
                    preload="none"
                    src={`/api/v1/voicemail-messages/${message.id}/content`}
                    onPlay={() => {
                      if (!message.heard)
                        void change(() =>
                          api.voicemailMessages.update({ id: message.id, heard: true }),
                        );
                    }}
                  />
                ),
              },
              {
                title: "Actions",
                key: "actions",
                render: (_, message: Message) => (
                  <Space>
                    {folder === "new" && (
                      <Button
                        onClick={() =>
                          change(() =>
                            api.voicemailMessages.update({ id: message.id, folder: "saved" }),
                          )
                        }
                      >
                        Save
                      </Button>
                    )}
                    <Popconfirm
                      title="Delete this message?"
                      okText="Delete"
                      onConfirm={() =>
                        change(() => api.voicemailMessages.delete({ id: message.id }))
                      }
                    >
                      <Button danger>Delete</Button>
                    </Popconfirm>
                  </Space>
                ),
              },
            ]}
          />
        </>
      )}
      <Greetings />
    </Page>
  );
}
