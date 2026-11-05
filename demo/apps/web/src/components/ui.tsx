import type { ComponentPropsWithoutRef, ReactNode } from 'react';

/** Small presentational building blocks shared by all dashboard pages (no client state here). */

/** Look of a text input without a width, for inputs that set their own width. */
export const inputBase =
  'block rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 shadow-sm ' +
  'placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 ' +
  'disabled:bg-slate-100 disabled:text-slate-500';

/** Full-width input, the default in forms. */
export const inputClass = `${inputBase} w-full`;

/**
 * Native `<select>` arrows sit flush with the border. `globals.css` draws an inset chevron;
 * the extra right padding keeps the label from running into it.
 */
export const selectBase =
  'block cursor-pointer appearance-none rounded-md border border-slate-300 bg-white pl-3 pr-12 ' +
  'text-sm text-slate-900 shadow-sm focus:border-indigo-500 focus:outline-none ' +
  'focus:ring-1 focus:ring-indigo-500 disabled:bg-slate-100 disabled:text-slate-500';

/** Full-width select, the default in forms. */
export const selectClass = `${selectBase} w-full py-2`;

/** Tighter vertical padding for the flow editor. */
export const smallSelectClass = `${selectBase} py-1.5`;

export const buttonClass = {
  primary:
    'inline-flex items-center justify-center rounded-md bg-indigo-600 px-3 py-2 text-sm font-medium text-white ' +
    'shadow-sm hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-1 ' +
    'disabled:cursor-not-allowed disabled:opacity-60',
  secondary:
    'inline-flex items-center justify-center rounded-md border border-slate-300 bg-white px-3 py-2 text-sm ' +
    'font-medium text-slate-700 shadow-sm hover:bg-slate-50 focus:outline-none focus:ring-2 ' +
    'focus:ring-indigo-500 focus:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60',
  danger:
    'inline-flex items-center justify-center rounded-md border border-red-200 bg-white px-3 py-2 text-sm ' +
    'font-medium text-red-700 shadow-sm hover:bg-red-50 focus:outline-none focus:ring-2 focus:ring-red-500 ' +
    'focus:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60',
} as const;

export type ButtonVariant = keyof typeof buttonClass;

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 className="text-2xl font-semibold text-slate-900">{title}</h1>
        {description ? (
          <p className="mt-1 max-w-2xl text-sm text-slate-600">{description}</p>
        ) : null}
      </div>
      {actions}
    </div>
  );
}

export function Card({
  title,
  description,
  children,
  className = '',
}: {
  title?: string;
  description?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`rounded-lg border border-slate-200 bg-white shadow-sm ${className}`}>
      {title ? (
        <header className="border-b border-slate-100 px-5 py-3">
          <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
          {description ? <p className="mt-0.5 text-xs text-slate-500">{description}</p> : null}
        </header>
      ) : null}
      <div className="p-5">{children}</div>
    </section>
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-slate-700">{label}</span>
      {children}
      {hint ? <span className="mt-1 block text-xs text-slate-500">{hint}</span> : null}
    </label>
  );
}

const badgeTone = {
  slate: 'bg-slate-100 text-slate-700',
  green: 'bg-emerald-100 text-emerald-800',
  amber: 'bg-amber-100 text-amber-800',
  red: 'bg-red-100 text-red-800',
  indigo: 'bg-indigo-100 text-indigo-800',
} as const;

export function Badge({
  tone = 'slate',
  children,
}: {
  tone?: keyof typeof badgeTone;
  children: ReactNode;
}) {
  return (
    <span
      className={`inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${badgeTone[tone]}`}
    >
      {children}
    </span>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-md border border-dashed border-slate-300 px-4 py-8 text-center text-sm text-slate-500">
      {children}
    </p>
  );
}

export function Table({ children }: { children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="min-w-full divide-y divide-slate-200 text-sm">{children}</table>
    </div>
  );
}

export function Th({ children, className = '' }: { children?: ReactNode; className?: string }) {
  return (
    <th
      scope="col"
      className={`px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-500 ${className}`}
    >
      {children}
    </th>
  );
}

export function Td({
  children,
  className = '',
  ...rest
}: ComponentPropsWithoutRef<'td'> & { children?: ReactNode }) {
  return (
    <td className={`px-3 py-2 align-middle text-slate-700 ${className}`} {...rest}>
      {children}
    </td>
  );
}

/** Inline code-like value (SIP domain, phone number). */
export function Mono({ children }: { children: ReactNode }) {
  return <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs">{children}</code>;
}

/** Formats a timestamp in the business time zone. */
export function formatDateTime(value: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
    hour12: false,
    timeZone,
  }).format(value);
}

/** "75" -> "1:15" */
export function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}
