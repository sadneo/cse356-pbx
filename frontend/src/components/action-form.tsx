"use client";

import { type ReactNode, useRef, useState } from "react";
import { type ActionState, idleState } from "@/lib/action-state";
import { notify, showSecret } from "./notice";
import { type ButtonVariant, buttonClass } from "./ui";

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
 * Block-form errors stay next to the fields. One-time secrets (SIP passwords) go to a sticky
 * corner card so they stay visible after the page revalidates and are not left on a stale form.
 *
 * Toasts are fired from this client then-handler. Wrapping the action in useActionState ran the
 * notify call on the server, so the browser never saw it.
 */
export function ActionForm({
  action,
  children,
  submitLabel,
  pendingLabel = "Saving…",
  variant = "primary",
  confirm,
  resetOnSuccess = false,
  inline = false,
  className = "",
  submitTestId,
}: ActionFormProps) {
  const formRef = useRef<HTMLFormElement>(null);
  const [state, setState] = useState<ActionState>(idleState);
  const [pending, setPending] = useState(false);

  return (
    <form
      ref={formRef}
      className={`${inline ? "flex flex-wrap items-center gap-2" : "space-y-4"} ${className}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (confirm && !window.confirm(confirm)) return;
        const data = new FormData(event.currentTarget);
        setPending(true);
        setState(idleState);
        void action(idleState, data)
          .then((result) => {
            setState(result.secret ? { ...result, secret: undefined } : result);
            if (result.secret) showSecret(result.secret);
            if (resetOnSuccess && result.status === "success") formRef.current?.reset();
            if (!result.message) return;
            if (result.status === "success") notify("success", result.message);
            if (result.status === "error" && inline) notify("error", result.message);
          })
          .finally(() => setPending(false));
      }}
    >
      {children}

      {!inline && state.status === "error" && state.message ? (
        <p role="alert" className="text-sm text-red-700">
          {state.message}
        </p>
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
