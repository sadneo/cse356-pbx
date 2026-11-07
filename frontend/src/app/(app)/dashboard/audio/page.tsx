import { ActionForm } from "@/components/action-form";
import { PageControls } from "@/components/page-controls";
import { Card, EmptyState, PageHeader, formatDateTime, formatDuration } from "@/components/ui";
import { canManage, requireTenantAuth } from "@/lib/auth/guard";
import { parseListPage } from "@/lib/pagination";
import { listAudio } from "@/lib/v1/services/audio";
import { deleteAudioAction } from "./actions";
import { AudioUploader } from "./audio-uploader";

export default async function AudioPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; size?: string }>;
}) {
  const { tenant, role } = await requireTenantAuth();
  const manage = canManage(role);
  const list = parseListPage(await searchParams);
  const result = await listAudio(tenant.id, list);
  const assets = result.rows;

  return (
    <>
      <PageHeader
        title="Audio"
        description="Recordings that your call flows play: greetings, menu prompts and closed messages. Use the built-in tones until you have your own recordings."
      />

      <div className="space-y-6">
        <Card>
          {assets.length === 0 ? (
            <EmptyState>No recordings yet.</EmptyState>
          ) : (
            <ul className="divide-y divide-slate-100">
              {assets.map((asset) => (
                <li
                  key={asset.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3"
                >
                  <div>
                    <p className="font-medium text-slate-900">{asset.name}</p>
                    <p className="text-xs text-slate-500">
                      {formatDuration(Math.round((asset.durationMs ?? 0) / 1000))} ·{" "}
                      {Math.max(1, Math.round(asset.sizeBytes / 1024))} KB ·{" "}
                      {asset.createdAt
                        ? formatDateTime(new Date(asset.createdAt), tenant.timezone)
                        : ""}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <audio controls preload="none" src={`/api/audio/${asset.id}`} className="h-9" />
                    {manage ? (
                      <ActionForm
                        action={deleteAudioAction}
                        submitLabel="Delete"
                        variant="danger"
                        confirm={`Delete "${asset.name}"?`}
                        inline
                      >
                        <input type="hidden" name="id" value={asset.id} />
                      </ActionForm>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>

        {manage ? (
          <Card title="Upload a recording">
            <AudioUploader />
          </Card>
        ) : null}
      </div>
      <PageControls
        pathname="/dashboard/audio"
        query={new URLSearchParams()}
        page={result.page}
        pageSize={result.pageSize}
        total={result.total}
        noun="recordings"
      />
    </>
  );
}
