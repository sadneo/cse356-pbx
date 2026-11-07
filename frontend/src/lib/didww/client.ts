/**
 * DIDWW API v3 (JSON:API). Course keys talk to the clone at DIDWW_API_BASE; locally this
 * module is unused and search/buy uses the in-process stock instead.
 */

export class DidwwRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "DidwwRequestError";
    this.status = status;
  }
}

export interface JsonApiResource {
  id: string;
  type: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<
    string,
    { data?: { id: string; type: string } | { id: string; type: string }[] | null }
  >;
}

export interface JsonApiDocument {
  data?: JsonApiResource | JsonApiResource[];
  included?: JsonApiResource[];
  errors?: { title?: string; detail?: string; status?: string }[];
  meta?: Record<string, unknown>;
}

export interface DidwwClientOptions {
  apiBase: string;
  apiKey: string;
  fetch?: typeof fetch;
}

export function didwwApiRoot(apiBase: string): string {
  const trimmed = apiBase.replace(/\/+$/, "");
  return /\/v3$/i.test(trimmed) ? trimmed : `${trimmed}/v3`;
}

export function includedOfType(
  document: JsonApiDocument,
  type: string,
  id: string | undefined,
): JsonApiResource | undefined {
  if (!id) return undefined;
  return document.included?.find((entry) => entry.type === type && entry.id === id);
}

export class DidwwClient {
  private readonly root: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: DidwwClientOptions) {
    this.root = didwwApiRoot(options.apiBase);
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async request(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
  ): Promise<JsonApiDocument> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.api+json",
      "Content-Type": "application/vnd.api+json",
      "Api-Key": this.apiKey,
    };
    const response = await this.fetchImpl(`${this.root}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = (await response.json().catch(() => null)) as JsonApiDocument | null;
    if (!response.ok) {
      const fromErrors = payload?.errors?.[0];
      throw new DidwwRequestError(
        response.status,
        fromErrors?.detail ?? fromErrors?.title ?? `DIDWW returned ${response.status}`,
      );
    }
    return payload ?? {};
  }
}
