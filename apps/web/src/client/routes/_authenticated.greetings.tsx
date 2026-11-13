import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Button, Flex, Input, Space, Table, Typography } from "antd";
import { api, orpc } from "../api.ts";
import { ErrorNotice, Page } from "../components.tsx";
import { useSubmission } from "../forms.tsx";
import { seconds } from "../media.ts";

export const Route = createFileRoute("/_authenticated/greetings")({ component: Greetings });

function Greetings() {
  const queryClient = useQueryClient();
  // shortcut: lists the newest 100 greetings; add paging when businesses keep more.
  const greetings = useQuery(orpc.audioAssets.list.queryOptions({ input: { limit: 100 } }));
  const { error, submit } = useSubmission();
  const [name, setName] = useState("");
  const [file, setFile] = useState<File>();
  const [inputKey, setInputKey] = useState(0);
  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.audioAssets.key() });
  return (
    <Page>
      <Typography.Title level={2}>Greetings</Typography.Title>
      <Typography.Paragraph>
        Upload greetings as WAV files: 16-bit PCM, mono, 8 kHz, at most 10 MiB.
      </Typography.Paragraph>
      <ErrorNotice error={error ?? greetings.error} />
      <Flex vertical gap="small">
        <Input
          aria-label="Greeting name"
          placeholder="Greeting name (optional)"
          maxLength={200}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <input
          key={inputKey}
          type="file"
          aria-label="Greeting WAV file"
          accept="audio/wav,.wav"
          onChange={(event) => setFile(event.target.files?.[0])}
        />
        <div>
          <Button
            type="primary"
            disabled={!file}
            onClick={() =>
              void submit(async () => {
                if (!file) return;
                // Browsers label WAV files inconsistently (audio/x-wav, audio/wave).
                const body = new File([file], file.name, { type: "audio/wav" });
                await api.audioAssets.upload({ query: name ? { name } : {}, body });
                setName("");
                setFile(undefined);
                setInputKey((key) => key + 1);
                await refresh();
              })
            }
          >
            Upload greeting
          </Button>
        </div>
      </Flex>
      <Table
        rowKey="id"
        pagination={false}
        loading={greetings.isPending}
        dataSource={greetings.data?.items ?? []}
        locale={{ emptyText: greetings.isPending ? "Loading greetings..." : "No greetings yet." }}
        columns={[
          { title: "Name", dataIndex: "name", render: (value: string | null) => value ?? "-" },
          { title: "Length", dataIndex: "durationMs", render: seconds },
          {
            title: "Uploaded",
            dataIndex: "createdAt",
            render: (createdAt: string) => new Date(createdAt).toLocaleString(),
          },
          {
            title: "Greeting",
            key: "actions",
            render: (_, greeting) => (
              <Space wrap>
                <audio
                  controls
                  preload="none"
                  aria-label={`Greeting ${greeting.name ?? greeting.id}`}
                  src={`/api/v1/audio-assets/${greeting.id}/content`}
                />
                <Button
                  danger
                  onClick={() =>
                    void submit(async () => {
                      await api.audioAssets.delete({ id: greeting.id });
                      await refresh();
                    })
                  }
                >
                  Delete
                </Button>
              </Space>
            ),
          },
        ]}
      />
    </Page>
  );
}
