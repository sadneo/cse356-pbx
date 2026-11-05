import { desc, eq, getDatabase, voicemails } from '@pbx/db';
import { ActionForm } from '@/components/action-form';
import {
  Badge,
  Card,
  EmptyState,
  PageHeader,
  formatDateTime,
  formatDuration,
} from '@/components/ui';
import { canManage, requireTenantAuth } from '@/lib/auth/guard';
import { deleteVoicemailAction, setVoicemailReadAction } from './actions';

export default async function VoicemailPage() {
  const { tenant, role } = await requireTenantAuth();
  const manage = canManage(role);
  const messages = await getDatabase()
    .select()
    .from(voicemails)
    .where(eq(voicemails.tenantId, tenant.id))
    .orderBy(desc(voicemails.createdAt))
    .limit(200);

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
                    {message.callerNumber ?? 'Unknown caller'}
                    {message.isRead ? null : <Badge tone="indigo">New</Badge>}
                    <Badge>{message.mailbox}</Badge>
                  </p>
                  <p className="text-xs text-slate-500">
                    {formatDateTime(message.createdAt, tenant.timezone)} ·{' '}
                    {formatDuration(message.durationSec ?? 0)}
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
                    submitLabel={message.isRead ? 'Mark unread' : 'Mark read'}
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
    </>
  );
}
