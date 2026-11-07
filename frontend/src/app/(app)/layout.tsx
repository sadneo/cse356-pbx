import type { ReactNode } from 'react';
import { and, count, eq, getDatabase, voicemails } from '@pbx/db';
import { logoutAction, switchBusinessAction } from '@/app/(auth)/actions';
import { RouteSpinner } from '@/components/route-spinner';
import { SidebarNav } from '@/components/sidebar-nav';
import { TenantSwitcher } from '@/components/tenant-switcher';
import { buttonClass } from '@/components/ui';
import { isPlatformAdmin, requireTenantAuth } from '@/lib/auth/guard';

export const dynamic = 'force-dynamic';

/** Frame of every dashboard page: login check, business switcher and navigation. */
export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const auth = await requireTenantAuth();

  const [unread] = await getDatabase()
    .select({ total: count() })
    .from(voicemails)
    .where(and(eq(voicemails.tenantId, auth.tenant.id), eq(voicemails.isRead, false)));

  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 flex h-screen w-60 shrink-0 flex-col border-r border-slate-200 bg-white p-4">
        <p className="mb-4 text-2xl font-bold tracking-tight text-indigo-700">PBX</p>
        <TenantSwitcher
          action={switchBusinessAction}
          current={auth.tenant.id}
          options={auth.tenants.map((entry) => ({ id: entry.tenant.id, name: entry.tenant.name }))}
        />
        <div className="mt-4 min-h-0 flex-1 overflow-y-auto">
          <SidebarNav
            items={[
              { href: '/dashboard', label: 'Overview' },
              { href: '/dashboard/numbers', label: 'Phone numbers' },
              { href: '/dashboard/extensions', label: 'Extensions' },
              { href: '/dashboard/flows', label: 'Call flows' },
              { href: '/dashboard/audio', label: 'Audio' },
              { href: '/dashboard/calls', label: 'Call log' },
              { href: '/dashboard/recordings', label: 'Recordings' },
              { href: '/dashboard/invoices', label: 'Invoices' },
              { href: '/dashboard/voicemail', label: 'Voicemail', badge: unread?.total ?? 0 },
              { href: '/dashboard/tickets', label: 'Tickets' },
              ...(isPlatformAdmin(auth.user.email)
                ? [{ href: '/dashboard/support', label: 'Open tickets' }]
                : []),
              { href: '/dashboard/blocklist', label: 'Blocklist' },
              { href: '/dashboard/phone', label: 'Test phone' },
              { href: '/dashboard/users', label: 'Users' },
              { href: '/dashboard/settings', label: 'Settings' },
            ]}
          />
        </div>
        <div className="shrink-0 border-t border-slate-100 pt-3">
          <p className="truncate text-sm font-medium text-slate-900">{auth.user.name}</p>
          <p className="mb-2 truncate text-xs text-slate-500">
            {auth.user.email} · {auth.role}
          </p>
          <form action={logoutAction}>
            <button type="submit" className={`${buttonClass.secondary} w-full`}>
              Log out
            </button>
          </form>
        </div>
      </aside>
      <main className="relative min-w-0 flex-1 p-8">
        <RouteSpinner />
        <div className="mx-auto max-w-5xl">{children}</div>
      </main>
    </div>
  );
}
