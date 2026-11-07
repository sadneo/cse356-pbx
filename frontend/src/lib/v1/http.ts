import { type ZodError, type ZodType, type z } from "zod";
import { ServiceError } from "./errors";
import { type V1Auth, authenticateV1, requireManage } from "./auth";

const MAX_JSON_BYTES = 256 * 1024;

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/** Voicemail, call recordings, and IVR prompts are 16-bit PCM mono 8 kHz WAV. */
export function wav(object: { body: BodyInit; contentLength?: number }): Response {
  return new Response(object.body, {
    headers: {
      "Content-Type": "audio/wav",
      ...(object.contentLength === undefined
        ? {}
        : { "Content-Length": String(object.contentLength) }),
      "Cache-Control": "private, no-store",
    },
  });
}

export function errorBody(error: ServiceError): Response {
  return json(
    {
      error: error.message,
      ...(error.fields ? { fields: error.fields } : {}),
    },
    error.status,
  );
}

export function fromZod(error: ZodError): ServiceError {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) {
    const field = String(issue.path[0] ?? "body");
    fields[field] ??= issue.message;
  }
  return new ServiceError(400, Object.values(fields)[0] ?? "Invalid request", fields);
}

export async function readJson<S extends ZodType>(
  request: Request,
  schema: S,
): Promise<z.output<S>> {
  const raw = await request.text();
  if (raw.length > MAX_JSON_BYTES) throw new ServiceError(413, "Request body is too large");
  if (!raw.trim()) throw new ServiceError(400, "Expected a JSON object");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ServiceError(400, "Expected a JSON object");
  }
  const result = schema.safeParse(parsed);
  if (!result.success) throw fromZod(result.error);
  return result.data;
}

export type AuthMode = "none" | "read" | "manage";

export interface V1Context {
  request: Request;
  url: URL;
  params: Record<string, string>;
  auth: V1Auth | null;
}

export async function runV1(
  request: Request,
  authMode: AuthMode,
  params: Record<string, string>,
  handler: (ctx: V1Context) => Promise<Response>,
): Promise<Response> {
  try {
    const auth = authMode === "none" ? null : await authenticateV1(request);
    if (authMode !== "none" && !auth) {
      return json({ error: "Not authenticated. Send Authorization: Bearer <apiKey>." }, 401);
    }
    if (authMode === "manage" && auth) requireManage(auth);
    return await handler({
      request,
      url: new URL(request.url),
      params,
      auth,
    });
  } catch (error) {
    if (error instanceof ServiceError) return errorBody(error);
    console.error("[api/v1]", error);
    return json({ error: "Internal error" }, 500);
  }
}
