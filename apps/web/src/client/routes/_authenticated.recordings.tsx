import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Button, Space, Table, Typography } from "antd";
import { api, orpc } from "../api.ts";
import { ErrorNotice, Page } from "../components.tsx";
import { useSubmission } from "../forms.tsx";
import { seconds } from "../media.ts";

export const Route = createFileRoute("/_authenticated/recordings")({ component: Recordings });

function Recordings() {
  const { actor } = Route.useRouteContext();
  const queryClient = useQueryClient();
  // shortcut: shows the newest 100 recordings; add paging when businesses keep more.
  const recordings = useQuery({
    ...orpc.recordings.list.queryOptions({ input: { limit: 100 } }),
    enabled: actor.role === "admin",
  });
  const { error, submit } = useSubmission();
  return (
    <Page>
      <Typography.Title level={2}>Recordings</Typography.Title>
      {actor.role !== "admin" ? (
        <Typography.Paragraph>Only administrators can manage call recordings.</Typography.Paragraph>
      ) : (
        <>
          <Typography.Paragraph>
            Calls are recorded while the call recording add-on is active.
          </Typography.Paragraph>
          <ErrorNotice error={error ?? recordings.error} />
          <Table
            rowKey="id"
            pagination={false}
            loading={recordings.isPending}
            dataSource={recordings.data?.items ?? []}
            locale={{
              emptyText: recordings.isPending ? "Loading recordings..." : "No recordings.",
            }}
            columns={[
              {
                title: "Started",
                dataIndex: "startedAt",
                render: (startedAt: string) => new Date(startedAt).toLocaleString(),
              },
              { title: "Length", dataIndex: "durationMs", render: seconds },
              {
                title: "Recording",
                key: "actions",
                render: (_, recording) => (
                  <Space wrap>
                    <audio
                      controls
                      preload="none"
                      aria-label={`Recording from ${new Date(recording.startedAt).toLocaleString()}`}
                      src={`/api/v1/recordings/${recording.id}/content`}
                    />
                    <Button
                      danger
                      onClick={() =>
                        void submit(async () => {
                          await api.recordings.delete({ id: recording.id });
                          await queryClient.invalidateQueries({
                            queryKey: orpc.recordings.key(),
                          });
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
        </>
      )}
    </Page>
  );
}
