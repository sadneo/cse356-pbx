import { badRequest } from "./errors";

/** Reads an optional query enum; unknown values are 400 instead of being dropped. */
export function optionalQueryEnum<T extends string>(
  url: URL,
  name: string,
  allowed: readonly T[],
): T | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return undefined;
  if ((allowed as readonly string[]).includes(raw)) return raw as T;
  const listed =
    allowed.length <= 2
      ? allowed.join(" or ")
      : `${allowed.slice(0, -1).join(", ")}, or ${allowed[allowed.length - 1]}`;
  throw badRequest(`${name} must be ${listed}.`, {
    [name]: `Must be ${listed}.`,
  });
}

/** Reads an optional ISO-8601 query timestamp; garbage is 400 instead of being dropped. */
export function optionalQueryDate(url: URL, name: string): Date | undefined {
  const raw = url.searchParams.get(name);
  if (!raw) return undefined;
  const value = new Date(raw);
  if (Number.isNaN(value.getTime())) {
    throw badRequest(`${name} must be an ISO-8601 timestamp.`, {
      [name]: "Must be an ISO-8601 timestamp.",
    });
  }
  return value;
}
