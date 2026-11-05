import { asc, eq, and, extensions, getDatabase, phoneNumbers } from '@pbx/db';
import { Card, EmptyState, PageHeader } from '@/components/ui';
import { requireTenantAuth } from '@/lib/auth/guard';
import { Softphone } from './softphone';

export default async function TestPhonePage() {
  const { tenant } = await requireTenantAuth();
  const db = getDatabase();
  const [staff, numbers] = await Promise.all([
    db
      .select({ number: extensions.number, displayName: extensions.displayName })
      .from(extensions)
      .where(and(eq(extensions.tenantId, tenant.id), eq(extensions.enabled, true)))
      .orderBy(asc(extensions.number)),
    db
      .select({ e164: phoneNumbers.e164 })
      .from(phoneNumbers)
      .where(eq(phoneNumbers.tenantId, tenant.id))
      .orderBy(asc(phoneNumbers.e164)),
  ]);

  return (
    <>
      <PageHeader
        title="Test phone"
        description="Place a real call from your browser to try a call flow: register one of your extensions, dial a business number and press keys at the menu."
      />
      {staff.length === 0 ? (
        <Card>
          <EmptyState>
            Create an extension first; the test phone registers as one of them.
          </EmptyState>
        </Card>
      ) : (
        <Softphone
          wsUrl={process.env.NEXT_PUBLIC_SIP_WS_URL ?? 'ws://localhost:8080'}
          sipDomain={tenant.sipDomain}
          stunUrl={process.env.NEXT_PUBLIC_STUN_URL || undefined}
          extensions={staff}
          numbers={numbers.map((number) => number.e164)}
        />
      )}
    </>
  );
}
