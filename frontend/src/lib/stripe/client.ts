/**
 * HTTP client for the course Stripe clone. Official Stripe.js talks to this host from the
 * browser; this module is the server side (Customers, SetupIntents, PaymentIntents).
 *
 * Bodies are form-encoded the way Stripe's API expects, including `metadata[tenantId]` nesting.
 * Card numbers never appear here: the browser confirms a SetupIntent, and we only store ids.
 */

export class StripeRequestError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "StripeRequestError";
    this.status = status;
    this.code = code;
  }
}

export interface StripeClientOptions {
  apiBase: string;
  secretKey: string;
  fetch?: typeof fetch;
}

/** `/v1` is appended when the configured base is the gateway origin without a version suffix. */
export function stripeApiRoot(apiBase: string): string {
  const trimmed = apiBase.replace(/\/+$/, "");
  return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

export function encodeStripeForm(
  value: Record<string, unknown>,
  prefix = "",
  params = new URLSearchParams(),
): URLSearchParams {
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined || entry === null) continue;
    const path = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(entry)) {
      entry.forEach((item, index) => {
        if (item !== undefined && item !== null && typeof item === "object") {
          encodeStripeForm(item as Record<string, unknown>, `${path}[${index}]`, params);
        } else if (item !== undefined && item !== null) {
          params.append(`${path}[${index}]`, String(item));
        }
      });
    } else if (typeof entry === "object") {
      encodeStripeForm(entry as Record<string, unknown>, path, params);
    } else if (typeof entry === "boolean") {
      params.append(path, entry ? "true" : "false");
    } else {
      params.append(path, String(entry));
    }
  }
  return params;
}

export class StripeClient {
  private readonly root: string;
  private readonly secretKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: StripeClientOptions) {
    this.root = stripeApiRoot(options.apiBase);
    this.secretKey = options.secretKey;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async request<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.secretKey}`,
      Accept: "application/json",
    };
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;

    const init: RequestInit = { method, headers };
    if (method !== "GET" && body) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      init.body = encodeStripeForm(body).toString();
    }

    const response = await this.fetchImpl(`${this.root}${path}`, init);
    const payload = (await response.json().catch(() => null)) as
      | { error?: { message?: string; code?: string }; message?: string }
      | T
      | null;

    if (
      payload &&
      typeof payload === "object" &&
      "error" in payload &&
      payload.error &&
      typeof payload.error === "object"
    ) {
      throw new StripeRequestError(
        response.status || 400,
        payload.error.message ?? "Payment gateway error",
        payload.error.code,
      );
    }
    if (!response.ok) {
      const message =
        payload && typeof payload === "object" && "message" in payload && payload.message
          ? String(payload.message)
          : `Payment gateway returned ${response.status}`;
      throw new StripeRequestError(response.status, message);
    }
    return payload as T;
  }
}
