import { createBusinessAction } from '@/app/(auth)/actions';
import { ActionForm } from '@/components/action-form';
import { TimezoneInput } from '@/components/timezone-input';
import { Badge, Card, Field, Mono, PageHeader, inputClass } from '@/components/ui';
import { canManage, requireTenantAuth } from '@/lib/auth/guard';
import { stripeBrowserConfig } from '@/lib/stripe/config';
import { getPrices } from '@/lib/v1/services/accounts';
import { listPaymentMethods } from '@/lib/v1/services/billing';
import { updateAddonsAction, updateBusinessAction } from './actions';
import { CardsPanel } from './cards';

export default async function SettingsPage() {
  const { tenant, role, tenants } = await requireTenantAuth();
  const manage = canManage(role);
  const cards = await listPaymentMethods(tenant.id);
  const prices = await getPrices();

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
              <Field
                label="Time zone"
                hint="Fixed at signup. Opening hours steps inside call flows keep their own time zone."
              >
                <p className="text-sm text-slate-800">{tenant.timezone}</p>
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
          title="Add-ons"
          description="International calling and call recording. Charges for these add-ons are billed with the rest of the account."
        >
          {manage ? (
            <ActionForm action={updateAddonsAction} submitLabel="Save add-ons" className="max-w-md">
              <label className="flex items-start gap-2 text-sm text-slate-700">
                <input
                  type="checkbox"
                  name="internationalCalling"
                  value="true"
                  defaultChecked={tenant.internationalEnabled}
                  className="mt-0.5"
                />
                <span>
                  International calling
                  <span className="mt-0.5 block text-xs text-slate-500">
                    {prices.internationalCallingCents} cents per 7-day period. Outbound
                    international dials return 403 while this is off.
                  </span>
                </span>
              </label>
              <label className="mt-3 flex items-start gap-2 text-sm text-slate-700">
                <input
                  type="checkbox"
                  name="callRecording"
                  value="true"
                  defaultChecked={tenant.recordingEnabled}
                  className="mt-0.5"
                />
                <span>
                  Call recording
                  <span className="mt-0.5 block text-xs text-slate-500">
                    {prices.callRecordingCents} cents per 7-day period. Answered calls are recorded
                    when this is on. Play them under Recordings.
                  </span>
                </span>
              </label>
            </ActionForm>
          ) : (
            <p className="text-sm text-slate-700">
              International calling {tenant.internationalEnabled ? 'on' : 'off'} · Call recording{' '}
              {tenant.recordingEnabled ? 'on' : 'off'}
            </p>
          )}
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
