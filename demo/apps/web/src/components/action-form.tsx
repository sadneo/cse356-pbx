'use client';

import { type ReactNode, useRef, useState } from 'react';
import { type ActionState, idleState } from '@/lib/action-state';
import { notify } from './notice';
import { type ButtonVariant, buttonClass } from './ui';

export type FormAction = (previous: ActionState, formData: FormData) => Promise<ActionState>;

interface ActionFormProps {
  action: FormAction;
  children?: ReactNode;
  submitLabel: string;
  pendingLabel?: string;
  variant?: ButtonVariant;
  /** Asks for confirmation before submitting (destructive actions). */
  confirm?: string;
  /** Empties the form after a successful submit. */
  resetOnSuccess?: boolean;
  /** Lays the form out as one compact row (table actions). */
  inline?: boolean;
  className?: string;
  /** Playwright test id on the submit button (login, tickets). */
  submitTestId?: string;
}

/**
 * Form wrapper for server actions: pending state, validation, one-time secrets, and toasts.
 *
 * The action is dispatched by hand instead of through `<form action>` because React resets the
 * form after every action, which would erase what the user typed when validation fails.
 *
 * Success (and inline-form errors) go to the corner toast so table rows are not shoved aside.
 * Block-form errors stay next to the fields. Secrets stay on the form so they can be copied.
 *
 * Toasts are fired from this client then-handler. Wrapping the action in useActionState ran the
 * notify call on the server, so the browser never saw it.
 */
export function ActionForm({
  action,
  children,
  submitLabel,
  pendingLabel = 'Saving…',
  variant = 'primary',
  confirm,
  resetOnSuccess = false,
  inline = false,
  className = '',
  submitTestId,
}: ActionFormProps) {
  const formRef = useRef<HTMLFormElement>(null);
  const [state, setState] = useState<ActionState>(idleState);
  const [pending, setPending] = useState(false);
  const [copied, setCopied] = useState(false);

  return (
    <form
      ref={formRef}
      className={`${inline ? 'flex flex-wrap items-center gap-2' : 'space-y-4'} ${className}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (confirm && !window.confirm(confirm)) return;
        const data = new FormData(event.currentTarget);
        setPending(true);
        void action(idleState, data)
          .then((result) => {
            setState(result);
            if (resetOnSuccess && result.status === 'success') formRef.current?.reset();
            if (!result.message) return;
            if (result.status === 'success') notify('success', result.message);
            if (result.status === 'error' && inline) notify('error', result.message);
          })
          .finally(() => setPending(false));
      }}
    >
      {children}

      {!inline && state.status === 'error' && state.message ? (
        <p role="alert" className="text-sm text-red-700">
          {state.message}
        </p>
      ) : null}

      {state.secret ? (
        <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm">
          <p className="font-medium text-amber-900">{state.secret.label}</p>
          <p className="mt-1 text-xs text-amber-800">
            Copy it now. It is not stored and cannot be shown again.
          </p>
          <div className="mt-2 flex items-center gap-2">
            <code className="rounded bg-white px-2 py-1 font-mono text-sm text-slate-900">
              {state.secret.value}
            </code>
            <button
              type="button"
              className={buttonClass.secondary}
              onClick={() => {
                void navigator.clipboard.writeText(state.secret?.value ?? '').then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2000);
                });
              }}
            >
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>
      ) : null}

      <button
        type="submit"
        disabled={pending}
        className={buttonClass[variant]}
        data-testid={submitTestId}
      >
        {pending ? pendingLabel : submitLabel}
      </button>
    </form>
  );
}
