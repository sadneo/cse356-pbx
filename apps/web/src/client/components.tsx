import type { ReactNode } from "react";

export function ErrorNotice({ error }: { error: unknown }) {
  if (!error) return null;
  return <p role="alert">{error instanceof Error ? error.message : "Operation failed"}</p>;
}

export function Field({
  label,
  errors,
  children,
}: {
  label: string;
  errors: readonly unknown[];
  children: ReactNode;
}) {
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
        {children}
      </label>
      {messages.length > 0 && <span role="alert">{messages.join(". ")}</span>}
    </div>
  );
}
