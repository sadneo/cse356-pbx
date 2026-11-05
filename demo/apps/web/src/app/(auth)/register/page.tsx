import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ActionForm } from '@/components/action-form';
import { TimezoneInput } from '@/components/timezone-input';
import { Field, inputClass } from '@/components/ui';
import { getAuth } from '@/lib/auth/guard';
import { getServerEnv } from '@/lib/env';
import { registerAction } from '../actions';

export const dynamic = 'force-dynamic';

export default async function RegisterPage() {
  if (await getAuth()) redirect('/dashboard');
  if (!getServerEnv().ALLOW_REGISTRATION) redirect('/login');

  return (
    <>
      <h1 className="mb-4 text-lg font-semibold text-slate-900">Create your account</h1>
      <ActionForm action={registerAction} submitLabel="Create account" pendingLabel="Creating…">
        <Field label="Your name">
          <input name="name" autoComplete="name" required className={inputClass} />
        </Field>
        <Field label="Email">
          <input
            name="email"
            type="email"
            autoComplete="username"
            required
            className={inputClass}
          />
        </Field>
        <Field label="Password" hint="At least 10 characters.">
          <input
            name="password"
            type="password"
            autoComplete="new-password"
            minLength={10}
            required
            className={inputClass}
          />
        </Field>
        <Field label="Business name" hint="For example the name of your restaurant.">
          <input name="businessName" required className={inputClass} />
        </Field>
        <Field label="Time zone" hint="Used for opening hours in your call flows.">
          <TimezoneInput />
        </Field>
      </ActionForm>
      <p className="mt-4 text-center text-sm text-slate-600">
        Already have an account?{' '}
        <Link href="/login" className="font-medium text-indigo-700 hover:underline">
          Log in
        </Link>
      </p>
    </>
  );
}
