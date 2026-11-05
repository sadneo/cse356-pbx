import { redirect } from 'next/navigation';
import { ActionForm } from '@/components/action-form';
import { Field, inputClass } from '@/components/ui';
import { getAuth } from '@/lib/auth/guard';
import { loginAction } from '../actions';

export const dynamic = 'force-dynamic';

export default async function LoginPage() {
  if (await getAuth()) redirect('/dashboard');

  return (
    <>
      <h1 className="mb-4 text-lg font-semibold text-slate-900">Log in</h1>
      <ActionForm action={loginAction} submitLabel="Log in" pendingLabel="Logging in…">
        <Field label="Email">
          <input
            name="email"
            type="email"
            autoComplete="username"
            required
            className={inputClass}
          />
        </Field>
        <Field label="Password">
          <input
            name="password"
            type="password"
            autoComplete="current-password"
            required
            className={inputClass}
          />
        </Field>
      </ActionForm>
    </>
  );
}
