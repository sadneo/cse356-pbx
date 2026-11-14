import { useId, useState, type HTMLInputTypeAttribute, type ReactNode } from "react";
import { createFormHook, createFormHookContexts, useSelector } from "@tanstack/react-form";
import {
  Button,
  Form as AntForm,
  Input as AntInput,
  Select as AntSelect,
  Space,
  TimePicker,
} from "antd";
import dayjs, { type Dayjs } from "dayjs";
import customParseFormat from "dayjs/plugin/customParseFormat";

dayjs.extend(customParseFormat);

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

const e164 = /^\+[1-9]\d{5,14}$/;

/** One of `options`, or an external phone number typed in E.164. */
function Destination({ label, options }: SelectProps) {
  const field = useFieldContext<string>();
  const value = useSelector(field.store, (state) => state.value);
  const [search, setSearch] = useState("");
  const external = [...new Set([search, value])].filter(
    (number) => e164.test(number) && !options.some((option) => option.value === number),
  );
  return (
    <Item label={label}>
      {(id) => (
        <AntSelect
          id={id}
          virtual={false}
          showSearch
          optionFilterProp="label"
          notFoundContent="Type an external number as + and country code, e.g. +12125550100"
          options={[
            ...options,
            ...external.map((number) => ({ value: number, label: `${number} (external)` })),
          ]}
          value={value}
          onSearch={setSearch}
          onBlur={field.handleBlur}
          onChange={(next: string) => field.handleChange(next)}
        />
      )}
    </Item>
  );
}

/** Free-form values such as phone numbers, entered as tags. */
function Tags({ label, placeholder }: { label: string; placeholder?: string }) {
  const field = useFieldContext<string[]>();
  const value = useSelector(field.store, (state) => state.value);
  return (
    <Item label={label}>
      {(id) => (
        <AntSelect
          id={id}
          mode="tags"
          open={false}
          suffixIcon={null}
          tokenSeparators={[",", " "]}
          placeholder={placeholder}
          value={value}
          onBlur={field.handleBlur}
          onChange={(next: string[]) => field.handleChange(next)}
        />
      )}
    </Item>
  );
}

export type TimeRange = { open: string; close: string };
// Times are HH:mm strings. The API ends a day at 24:00, which a picker shows as 23:59.
const pickerTime = (time: string) => dayjs(time === "24:00" ? "23:59" : time, "HH:mm");
const apiTime = (time: Dayjs, closing: boolean) =>
  closing && time.format("HH:mm") === "23:59" ? "24:00" : time.format("HH:mm");

/** A list of same-day time ranges, such as one weekday's open hours. */
function TimeRanges({ label }: { label: string }) {
  const field = useFieldContext<TimeRange[]>();
  const ranges = useSelector(field.store, (state) => state.value);
  return (
    <Item label={label}>
      {(id) => (
        <Space id={id} wrap>
          {ranges.map((range, index) => (
            <Space.Compact key={index}>
              <TimePicker.RangePicker
                aria-label={`${label} ${index + 1}`}
                format="HH:mm"
                placeholder={["Opens", "Closes"]}
                minuteStep={5}
                allowClear={false}
                // Enter confirms a typed time; it must not also submit the surrounding form.
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.preventDefault();
                }}
                value={[pickerTime(range.open), pickerTime(range.close)]}
                onChange={(times) => {
                  const [open, close] = times ?? [];
                  if (open && close)
                    field.handleChange(
                      ranges.with(index, {
                        open: apiTime(open, false),
                        close: apiTime(close, true),
                      }),
                    );
                }}
              />
              <Button onClick={() => field.handleChange(ranges.filter((_, i) => i !== index))}>
                Remove
              </Button>
            </Space.Compact>
          ))}
          <Button
            onClick={() => field.handleChange([...ranges, { open: "09:00", close: "17:00" }])}
          >
            Add hours
          </Button>
        </Space>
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
  fieldComponents: { Destination, Input, Select, Tags, TextArea, TimeRanges },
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
