import type { ZodError } from "zod";

/**
 * Result of a server action as shown by the dashboard forms. It is plain data so it can cross the
 * server/client boundary; `secret` carries values that must be shown exactly once.
 */
export interface ActionState {
  status: "idle" | "success" | "error";
  message?: string;
  /** Validation messages keyed by form field name. */
  fieldErrors?: Record<string, string>;
  /** For example a freshly generated SIP password. Never persisted anywhere. */
  secret?: { label: string; value: string };
  /**
   * Stripe.js SetupIntent client_secret. The card number stays in the browser; this is not a PAN.
   */
  setupIntentClientSecret?: string;
}

export const idleState: ActionState = { status: "idle" };

export function succeed(
  message: string,
  extra: Pick<ActionState, "secret" | "setupIntentClientSecret"> = {},
): ActionState {
  return { status: "success", message, ...extra };
}

export function fail(message: string, fieldErrors?: Record<string, string>): ActionState {
  return { status: "error", message, ...(fieldErrors ? { fieldErrors } : {}) };
}

/** Keeps the first message per field, which is the most relevant one for a form. */
export function zodFieldErrors(error: ZodError): Record<string, string> {
  const result: Record<string, string> = {};
  for (const issue of error.issues) {
    const field = String(issue.path[0] ?? "form");
    result[field] ??= issue.message;
  }
  return result;
}

/** A validation failure as an action result. */
export function invalid(error: ZodError): ActionState {
  const fieldErrors = zodFieldErrors(error);
  return fail(Object.values(fieldErrors)[0] ?? "Please check the form.", fieldErrors);
}
