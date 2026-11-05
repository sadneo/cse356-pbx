import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ActionForm } from '@/components/action-form';
import { Field, inputClass } from '@/components/ui';
import { getAuth } from '@/lib/auth/guard';
import { getServerEnv } from '@/lib/env';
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
      {getServerEnv().ALLOW_REGISTRATION ? (
        <p className="mt-4 text-center text-sm text-slate-600">
          New here?{' '}
          <Link href="/register" className="font-medium text-indigo-700 hover:underline">
            Create an account
          </Link>
        </p>
      ) : null}
    </>
  );
}
