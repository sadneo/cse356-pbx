import { useId, useState, type HTMLInputTypeAttribute, type ReactNode } from "react";
import { createFormHook, createFormHookContexts, useSelector } from "@tanstack/react-form";
import { Button, Form as AntForm, Input as AntInput, Select as AntSelect } from "antd";

const { fieldContext, formContext, useFieldContext, useFormContext } = createFormHookContexts();

// TanStack Form owns the value; the unnamed Form.Item only renders the label and errors.
function Item({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const field = useFieldContext<string>();
  const errors: readonly unknown[] = useSelector(field.store, (state) => state.meta.errors);
  const id = useId();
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
    <AntForm.Item
      label={label}
      htmlFor={id}
      {...(messages.length > 0 && {
        validateStatus: "error",
        help: <span role="alert">{messages.join(". ")}</span>,
      })}
    >
      {children(id)}
    </AntForm.Item>
  );
}

type InputProps = {
  label: string;
  type?: HTMLInputTypeAttribute;
  autoComplete?: string;
  required?: boolean;
};

function Input({ label, type, ...props }: InputProps) {
  const field = useFieldContext<string>();
  const value = useSelector(field.store, (state) => state.value);
  const Control = type === "password" ? AntInput.Password : AntInput;
  return (
    <Item label={label}>
      {(id) => (
        <Control
          {...props}
          {...(type && type !== "password" ? { type } : {})}
          id={id}
          name={field.name}
          value={value}
          onBlur={field.handleBlur}
          onChange={(event) => field.handleChange(event.target.value)}
        />
      )}
    </Item>
  );
}

function TextArea({ label }: { label: string }) {
  const field = useFieldContext<string>();
  const value = useSelector(field.store, (state) => state.value);
  return (
    <Item label={label}>
      {(id) => (
        <AntInput.TextArea
          id={id}
          name={field.name}
          rows={5}
          value={value}
          onBlur={field.handleBlur}
          onChange={(event) => field.handleChange(event.target.value)}
        />
      )}
    </Item>
  );
}

type SelectProps = {
  label: string;
  disabled?: boolean;
  options: { value: string; label: string }[];
};

function Select({ label, ...props }: SelectProps) {
  const field = useFieldContext<string>();
  const value = useSelector(field.store, (state) => state.value);
  return (
    <Item label={label}>
      {(id) => (
        // Non-virtual options keep real role="option" elements for assistive technology.
        <AntSelect
          {...props}
          id={id}
          virtual={false}
          value={value}
          onBlur={field.handleBlur}
          onChange={(next: string) => field.handleChange(next)}
        />
      )}
    </Item>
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
    <AntForm layout="vertical" onFinish={() => void form.handleSubmit()}>
      {children}
      <form.Subscribe selector={(state) => state.isSubmitting}>
        {(submitting) => (
          <Button type="primary" htmlType="submit" data-testid={submitTestId} disabled={submitting}>
            {submitting ? pending : submit}
          </Button>
        )}
      </form.Subscribe>
    </AntForm>
  );
}

export const { useAppForm } = createFormHook({
  fieldContext,
  formContext,
  fieldComponents: { Input, Select, TextArea },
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
