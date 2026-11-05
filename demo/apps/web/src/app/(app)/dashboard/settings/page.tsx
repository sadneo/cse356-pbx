import { createBusinessAction } from '@/app/(auth)/actions';
import { ActionForm } from '@/components/action-form';
import { TimezoneInput } from '@/components/timezone-input';
import { Badge, Card, Field, Mono, PageHeader, inputClass } from '@/components/ui';
import { canManage, requireTenantAuth } from '@/lib/auth/guard';
import { stripeBrowserConfig } from '@/lib/stripe/config';
import { listPaymentMethods } from '@/lib/v1/services/billing';
import { updateBusinessAction } from './actions';
import { CardsPanel } from './cards';

export default async function SettingsPage() {
  const { tenant, role, tenants } = await requireTenantAuth();
  const manage = canManage(role);
  const cards = await listPaymentMethods(tenant.id);

  return (
    <>
      <PageHeader title="Settings" />
      <div className="space-y-6">
        <Card title="Business">
          {manage ? (
            <ActionForm action={updateBusinessAction} submitLabel="Save" className="max-w-md">
              <Field label="Business name">
                <input
                  name="name"
                  defaultValue={tenant.name}
                  required
                  maxLength={80}
                  className={inputClass}
                />
              </Field>
              <Field label="Time zone">
                <TimezoneInput defaultValue={tenant.timezone} />
              </Field>
            </ActionForm>
          ) : (
            <p className="text-sm text-slate-700">
              {tenant.name} · {tenant.timezone}
            </p>
          )}
        </Card>

        <Card
          title="Phone system"
          description="Fixed values that phones and the platform use for this business."
        >
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]">
            <dt className="text-slate-500">SIP domain</dt>
            <dd>
              <Mono>{tenant.sipDomain}</Mono>
            </dd>
            <dt className="text-slate-500">Your role</dt>
            <dd>
              <Badge tone="indigo">{role}</Badge>
            </dd>
          </dl>
          <p className="mt-3 text-xs text-slate-500">
            The SIP domain cannot be changed because extension passwords are tied to it.
          </p>
        </Card>

        <Card
          title="Cards"
          description="Saved with a SetupIntent. The number never reaches this server. A new card is charged against overdue invoices immediately."
        >
          <CardsPanel stripe={stripeBrowserConfig()} cards={cards} canEdit={manage} />
        </Card>

        <Card title="Your businesses">
          <ul className="mb-4 space-y-1 text-sm text-slate-700">
            {tenants.map((entry) => (
              <li key={entry.tenant.id}>
                {entry.tenant.name} <span className="text-slate-400">· {entry.role}</span>
              </li>
            ))}
          </ul>
          <ActionForm
            action={createBusinessAction}
            submitLabel="Add a business"
            pendingLabel="Creating…"
            className="max-w-md"
          >
            <Field label="New business name">
              <input name="name" required maxLength={80} className={inputClass} />
            </Field>
            <Field label="Time zone">
              <TimezoneInput name="timezone" />
            </Field>
          </ActionForm>
        </Card>
      </div>
    </>
  );
}
