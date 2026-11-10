import { useState, type ChangeEvent, type HTMLInputTypeAttribute, type ReactNode } from "react";
import { createFormHook, createFormHookContexts, useSelector } from "@tanstack/react-form";

const { fieldContext, formContext, useFieldContext, useFormContext } = createFormHookContexts();

type InputProps = {
  label: string;
  as?: "input" | "select";
  type?: HTMLInputTypeAttribute;
  autoComplete?: string;
  required?: boolean;
  disabled?: boolean;
  children?: ReactNode;
};

function Input({ label, as: Control = "input", ...props }: InputProps) {
  const field = useFieldContext<string>();
  const state = useSelector(field.store);
  const errors: readonly unknown[] = state.meta.errors;
  const messages = errors.flatMap((error) => {
    if (typeof error === "string") return [error];
    if (
      typeof error === "object" &&
      error !== null &&
      "message" in error &&
      typeof error.message === "string"
    )
      return [error.message];
    return [];
  });
  return (
    <div className="field">
      <label>
        {label}
        <Control
          {...props}
          aria-label={label}
          name={field.name}
          value={state.value}
          onBlur={field.handleBlur}
          onChange={(event: ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
            field.handleChange(event.target.value)
          }
        />
      </label>
      {messages.length > 0 && <span role="alert">{messages.join(". ")}</span>}
    </div>
  );
}

type FormProps = {
  children: ReactNode;
  submit: string;
  pending?: string;
  submitTestId?: string;
};

function Form({ children, submit, pending = submit, submitTestId }: FormProps) {
  const form = useFormContext();
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void form.handleSubmit();
      }}
    >
      {children}
      <form.Subscribe selector={(state) => state.isSubmitting}>
        {(submitting) => (
          <button type="submit" data-testid={submitTestId} disabled={submitting}>
            {submitting ? pending : submit}
          </button>
        )}
      </form.Subscribe>
    </form>
  );
}

export const { useAppForm } = createFormHook({
  fieldContext,
  formContext,
  fieldComponents: { Input },
  formComponents: { Form },
});

export function useSubmission() {
  const [error, setError] = useState<unknown>();
  async function submit(work: () => Promise<void>) {
    setError(undefined);
    try {
      await work();
    } catch (cause) {
      setError(cause);
    }
  }
  return { error, submit };
}
