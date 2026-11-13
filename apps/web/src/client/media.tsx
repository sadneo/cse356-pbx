// Greetings (shown on the Voicemail page) and recordings (shown to administrators on Call history).
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Flex, Input, Popconfirm, Table, Typography } from "antd";
import type { PublicApiOutputs } from "@pbx/contracts/api";
import { api, orpc } from "./api.ts";
import { ErrorNotice, seconds } from "./components.tsx";
import { useSubmission } from "./forms.tsx";

type Greeting = PublicApiOutputs["audioAssets"]["list"]["items"][number];
type Recording = PublicApiOutputs["recordings"]["list"]["items"][number];

export function Greetings() {
  const queryClient = useQueryClient();
  // shortcut: shows the newest 100 greetings; add paging if businesses keep more.
  const greetings = useQuery(orpc.audioAssets.list.queryOptions({ input: { limit: 100 } }));
  const { error, submit } = useSubmission();
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState("");
  const [inputKey, setInputKey] = useState(0);
  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.audioAssets.key() });
  const upload = () =>
    submit(async () => {
      if (!file) throw new Error("Choose a WAV file first");
      // Browsers label WAV files inconsistently (audio/x-wav, audio/wave); the API takes audio/wav.
      const body = new File([file], file.name, { type: "audio/wav" });
      await api.audioAssets.upload({ query: name ? { name } : {}, body });
      setFile(null);
      setName("");
      setInputKey((key) => key + 1);
      await refresh();
    });
  const remove = (greeting: Greeting) =>
    submit(async () => {
      await api.audioAssets.delete({ id: greeting.id });
      await refresh();
    });
  return (
    <>
      <Typography.Title level={3}>Greetings</Typography.Title>
      <Typography.Paragraph>
        Upload greetings for IVR menus and voicemail boxes as WAV files: 16-bit PCM, mono, 8 kHz, at
        most 10 MiB.
      </Typography.Paragraph>
      <ErrorNotice error={greetings.error ?? error} />
      <Flex gap="small" wrap>
        <input
          key={inputKey}
          type="file"
          accept=".wav,audio/wav"
          aria-label="Greeting file"
          onChange={(event) => setFile(event.target.files?.[0] ?? null)}
        />
        <Input
          aria-label="Greeting name"
          placeholder="Name (optional)"
          value={name}
          maxLength={200}
          onChange={(event) => setName(event.target.value)}
          style={{ maxWidth: 240 }}
        />
        <Button type="primary" onClick={() => void upload()} disabled={!file}>
          Upload greeting
        </Button>
      </Flex>
      <Table
        rowKey="id"
        pagination={false}
        loading={greetings.isPending}
        dataSource={greetings.data?.items ?? []}
        locale={{ emptyText: greetings.isPending ? "Loading..." : "No greetings yet." }}
        columns={[
          {
            title: "Name",
            dataIndex: "name",
            render: (value: string | null) => value ?? "Untitled",
          },
          { title: "Length", dataIndex: "durationMs", render: seconds },
          {
            title: "Uploaded",
            dataIndex: "createdAt",
            render: (at: string) => new Date(at).toLocaleString(),
          },
          {
            title: "Play",
            key: "play",
            render: (_, greeting: Greeting) => (
              <audio controls preload="none" src={`/api/v1/audio-assets/${greeting.id}/content`} />
            ),
          },
          {
            title: "Actions",
            key: "actions",
            render: (_, greeting: Greeting) => (
              <Popconfirm
                title={`Delete ${greeting.name ?? "this greeting"}?`}
                okText="Delete"
                onConfirm={() => remove(greeting)}
              >
                <Button danger>Delete</Button>
              </Popconfirm>
            ),
          },
        ]}
      />
    </>
  );
}

export function Recordings() {
  const queryClient = useQueryClient();
  // shortcut: shows the newest 100 recordings; add paging for busier businesses.
  const recordings = useQuery(orpc.recordings.list.queryOptions({ input: { limit: 100 } }));
  const { error, submit } = useSubmission();
  const remove = (recording: Recording) =>
    submit(async () => {
      await api.recordings.delete({ id: recording.id });
      await queryClient.invalidateQueries({ queryKey: orpc.recordings.key() });
    });
  return (
    <>
      <Typography.Title level={3}>Recordings</Typography.Title>
      <Typography.Paragraph>
        With the call recording add-on, every call of your business is recorded.
      </Typography.Paragraph>
      <ErrorNotice error={recordings.error ?? error} />
      <Table
        rowKey="id"
        pagination={false}
        loading={recordings.isPending}
        dataSource={recordings.data?.items ?? []}
        locale={{ emptyText: recordings.isPending ? "Loading..." : "No recordings." }}
        columns={[
          {
            title: "Started",
            dataIndex: "startedAt",
            render: (at: string) => new Date(at).toLocaleString(),
          },
          { title: "Length", dataIndex: "durationMs", render: seconds },
          { title: "Call", dataIndex: "sessionId" },
          {
            title: "Play",
            key: "play",
            render: (_, recording: Recording) => (
              <audio controls preload="none" src={`/api/v1/recordings/${recording.id}/content`} />
            ),
          },
          {
            title: "Actions",
            key: "actions",
            render: (_, recording: Recording) => (
              <Popconfirm
                title="Delete this recording?"
                okText="Delete"
                onConfirm={() => remove(recording)}
              >
                <Button danger>Delete</Button>
              </Popconfirm>
            ),
          },
        ]}
      />
    </>
  );
}
