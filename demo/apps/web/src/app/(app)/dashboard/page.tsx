import { logoutAction } from '@/app/(auth)/actions';
import { requireTenantAuth } from '@/lib/auth/guard';

export const dynamic = 'force-dynamic';

/** Temporary signed-in landing until the dashboard shell lands. */
export default async function DashboardPage() {
  const auth = await requireTenantAuth();

  return (
    <main className="mx-auto max-w-lg px-4 py-16">
      <h1 className="text-xl font-semibold text-slate-900">{auth.tenant.name}</h1>
      <p className="mt-2 text-sm text-slate-600">{auth.user.email}</p>
      <p className="mt-1 font-mono text-xs text-slate-500">{auth.tenant.sipDomain}</p>
      <form action={logoutAction} className="mt-6">
        <button
          type="submit"
          className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 shadow-sm hover:bg-slate-50"
        >
          Log out
        </button>
      </form>
    </main>
  );
}
