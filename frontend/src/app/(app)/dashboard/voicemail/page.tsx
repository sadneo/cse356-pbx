import { ActionForm } from "@/components/action-form";
import { PageControls } from "@/components/page-controls";
import {
  Badge,
  Card,
  EmptyState,
  PageHeader,
  formatDateTime,
  formatDuration,
} from "@/components/ui";
import { canManage, requireTenantAuth } from "@/lib/auth/guard";
import { parseListPage } from "@/lib/pagination";
import { listVoicemail } from "@/lib/v1/services/calls";
import { deleteVoicemailAction, setVoicemailReadAction } from "./actions";

export default async function VoicemailPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; size?: string }>;
}) {
  const { tenant, role } = await requireTenantAuth();
  const manage = canManage(role);
  const list = parseListPage(await searchParams);
  const result = await listVoicemail(tenant.id, list);
  const messages = result.rows;

  return (
    <>
      <PageHeader
        title="Voicemail"
        description="Messages left by callers through the voicemail step of a call flow."
      />
      <Card>
        {messages.length === 0 ? (
          <EmptyState>No messages yet.</EmptyState>
        ) : (
          <ul className="divide-y divide-slate-100">
            {messages.map((message) => (
              <li
                key={message.id}
                className="flex flex-wrap items-center justify-between gap-3 py-3"
              >
                <div>
                  <p className="flex items-center gap-2 font-medium text-slate-900">
                    {message.callerNumber ?? "Unknown caller"}
                    {message.isRead ? null : <Badge tone="indigo">New</Badge>}
                    <Badge>{message.mailbox}</Badge>
                  </p>
                  <p className="text-xs text-slate-500">
                    {message.createdAt
                      ? formatDateTime(new Date(message.createdAt), tenant.timezone)
                      : ""}{" "}
                    · {formatDuration(message.durationSec ?? 0)}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <audio
                    controls
                    preload="none"
                    src={`/api/voicemail/${message.id}/audio`}
                    className="h-9"
                  />
                  <ActionForm
                    action={setVoicemailReadAction}
                    submitLabel={message.isRead ? "Mark unread" : "Mark read"}
                    variant="secondary"
                    inline
                  >
                    <input type="hidden" name="id" value={message.id} />
                    <input type="hidden" name="read" value={String(!message.isRead)} />
                  </ActionForm>
                  {manage ? (
                    <ActionForm
                      action={deleteVoicemailAction}
                      submitLabel="Delete"
                      variant="danger"
                      confirm="Delete this message?"
                      inline
                    >
                      <input type="hidden" name="id" value={message.id} />
                    </ActionForm>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <PageControls
        pathname="/dashboard/voicemail"
        query={new URLSearchParams()}
        page={result.page}
        pageSize={result.pageSize}
        total={result.total}
        noun="messages"
      />
    </>
  );
}
