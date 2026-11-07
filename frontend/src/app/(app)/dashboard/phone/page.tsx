import { Card, EmptyState, PageHeader } from '@/components/ui';
import { requireTenantAuth } from '@/lib/auth/guard';
import { loadSoftphoneDirectory } from '@/lib/softphone';
import { Softphone } from './softphone';

export default async function TestPhonePage() {
  const { tenant } = await requireTenantAuth();
  const directory = await loadSoftphoneDirectory(tenant.id);

  return (
    <>
      <PageHeader
        title="Test phone"
        description="The same WebRTC phone as the overview. Register an extension, then dial, answer, hold or transfer."
      />
      {directory.extensions.length === 0 ? (
        <Card>
          <EmptyState>
            Create an extension first; the test phone registers as one of them.
          </EmptyState>
        </Card>
      ) : (
        <Softphone
          wsUrl={directory.wsUrl}
          sipDomain={tenant.sipDomain}
          stunUrl={directory.stunUrl}
          extensions={directory.extensions}
          numbers={directory.numbers}
        />
      )}
    </>
  );
}
