export function ErrorNotice({ error }: { error: unknown }) {
  if (!error) return null;
  return <p role="alert">{error instanceof Error ? error.message : "Operation failed"}</p>;
}
