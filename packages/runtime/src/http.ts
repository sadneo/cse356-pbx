import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { parse as parseCookie } from "hono/utils/cookie";
import { onError, ORPCError, os, type AnyRouter } from "@orpc/server";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { RPCHandler } from "@orpc/server/fetch";
import type { StandardHandlerOptions } from "@orpc/server/standard";
import { timingSafeEqual } from "node:crypto";
import { gate } from "./gate.ts";
import { logger } from "./log.ts";

export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

export function equalSecrets(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export const SESSION_COOKIE = "pbx_session";
export const OPERATOR_SESSION_COOKIE = "pbx_operator_session";
/**
 * Marks customer session tokens issued for an operator's read-only view of a business. The dot is
 * outside the base64url alphabet, so a regular token never starts with it, and the session is
 * looked up by the hash of the whole token, so the prefix cannot be removed or added.
 */
export const VIEW_TOKEN_PREFIX = "view.";

export function sessionToken(headers: Headers, cookie = SESSION_COOKIE): string {
  const authorization = headers.get("authorization");
  if (authorization?.startsWith("Bearer ")) return authorization.slice(7);
  return parseCookie(headers.get("cookie") ?? "", cookie)[cookie] ?? "";
}

const safeMethods = ["GET", "HEAD", "OPTIONS"];
// Logging in or out replaces the session, and operator routes use the operator session.
const viewExempt = /^\/api\/v1\/(?:auth|operator)\//;

export interface RequestContext {
  headers: Headers;
  responseHeaders: Headers;
  // Aborts when the client disconnects.
  signal: AbortSignal;
}

// FreeSWITCH modules (xml_curl, json_cdr, httapi) can only send Basic credentials.
export function requireInternal(headers: Headers) {
  const token = requiredEnv("INTERNAL_TOKEN");
  const given = headers.get("authorization") ?? "";
  const basic = `Basic ${Buffer.from(`freeswitch:${token}`).toString("base64")}`;
  if (!equalSecrets(given, `Bearer ${token}`) && !equalSecrets(given, basic)) {
    throw new ORPCError("UNAUTHORIZED");
  }
}

export const databaseErrors = os.middleware(async ({ next }) => {
  try {
    return await next();
  } catch (error) {
    const code =
      (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
    if (code === "23505") throw new ORPCError("CONFLICT", { message: "Resource already exists" });
    // lock_timeout expired: another transaction holds the rows this request needs.
    if (code === "55P03")
      throw new ORPCError("SERVICE_UNAVAILABLE", {
        message: "Resource is busy, try again shortly",
      });
    throw error;
  }
});

class UploadBusy extends Error {}
// Shared by every upload route in the process: uploads hold a database transaction while they
// stream. Waiting briefly absorbs bursts of short internal recording and voicemail uploads.
const uploadGate = gate(1, 64, 10_000, () => new UploadBusy());

export function createApp(
  uploads: Record<string, number> = {},
  authorizeUpload?: (path: string, headers: Headers) => Promise<void>,
) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.header("cache-control", "no-store");
    const origin = c.req.header("origin");
    if (
      !safeMethods.includes(c.req.method) &&
      !viewExempt.test(c.req.path) &&
      sessionToken(c.req.raw.headers).startsWith(VIEW_TOKEN_PREFIX)
    ) {
      return c.json({ message: "Read-only view: changes are disabled" }, 403);
    }
    if (origin && !safeMethods.includes(c.req.method) && origin !== requiredEnv("PUBLIC_ORIGIN")) {
      return c.json({ message: "Invalid origin" }, 403);
    }
    const upload = c.req.method === "POST" && Object.hasOwn(uploads, c.req.path);
    const type = c.req.header("content-type")?.split(";")[0]?.trim();
    const jsonMutation = c.req.path.startsWith("/api/") && !safeMethods.includes(c.req.method);
    // audio/wav forces a CORS preflight; cross-site HTML forms cannot send it.
    if (
      (jsonMutation || upload) &&
      (upload ? type !== "audio/wav" : type !== undefined && type !== "application/json")
    ) {
      return c.json({ message: upload ? "Use audio/wav" : "Use application/json" }, 415);
    }
    const limit = upload ? uploads[c.req.path]! : 1024 * 1024;
    const enforceLimit = bodyLimit({
      maxSize: limit,
      onError: (c) => c.json({ message: "Payload too large" }, 413),
    });
    if (!upload)
      return enforceLimit(c, async () => {
        if (
          jsonMutation &&
          type === undefined &&
          (await c.req.raw.clone().arrayBuffer()).byteLength > 0
        ) {
          c.res = c.json({ message: "Use application/json" }, 415);
          return;
        }
        await next();
      });
    if (!authorizeUpload)
      throw new ORPCError("SERVICE_UNAVAILABLE", { message: "Upload authorization unavailable" });
    await authorizeUpload(c.req.path, c.req.raw.headers);
    try {
      return await uploadGate(async () => {
        if (Number(c.req.header("content-length")) > limit)
          return c.json({ message: "Payload too large" }, 413);
        // Count actual bytes as well: Content-Length alone is not an upload trust boundary.
        const headers = new Headers(c.req.raw.headers);
        headers.delete("content-length");
        // oRPC file validation compares the exact type, so drop accepted MIME parameters.
        headers.set("content-type", "audio/wav");
        const body = c.req.raw.body;
        if (body) {
          let size = 0;
          // Streams on to the handler; going over the limit errors the body with a 413.
          const counted = body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, controller) {
                size += chunk.length;
                if (size > limit)
                  throw new ORPCError("PAYLOAD_TOO_LARGE", { message: "Payload too large" });
                controller.enqueue(chunk);
              },
            }),
          );
          c.req.raw = new Request(c.req.raw, {
            method: "POST",
            headers,
            duplex: "half",
            body: counted,
          });
        }
        return await next();
      }, c.req.raw.signal);
    } catch (error) {
      if (!(error instanceof UploadBusy)) throw error;
      c.header("retry-after", "1");
      return c.json({ message: "Too many uploads in progress" }, 503);
    }
  });
  app.get("/healthz", (c) => c.json({ ok: true }));
  // Startup connects to the database and broker before listening, so a listening process is
  // ready. Probing the database here would let a busy pool pull the only pod out of its Service.
  app.get("/readyz", (c) => c.json({ ok: true }));
  app.onError((error, c) => {
    if (error instanceof ORPCError && error.status < 500)
      return Response.json({ message: error.message }, { status: error.status });
    logger.error({ err: error }, "request_failed");
    if (error instanceof ORPCError)
      return Response.json({ message: error.message }, { status: error.status });
    return c.json({ message: "Internal server error" }, 500);
  });
  return app;
}

export function mountApi(app: Hono, router: AnyRouter, mode: "rest" | "rpc" = "rest") {
  // Expected client errors (4xx ORPCError) stay quiet; oRPC answers everything else with a bare 500.
  const options: StandardHandlerOptions<RequestContext> = {
    clientInterceptors: [
      onError((error, { path }) => {
        if (!(error instanceof ORPCError) || error.status >= 500)
          logger.error({ err: error, path: path.join(".") }, "procedure_failed");
      }),
    ],
  };
  const handler =
    mode === "rest" ? new OpenAPIHandler(router, options) : new RPCHandler(router, options);
  const prefix = mode === "rest" ? "/api/v1" : "/internal/rpc";
  app.use(`${prefix}/*`, async (c, next) => {
    const responseHeaders = new Headers();
    const { matched, response } = await handler.handle(c.req.raw, {
      prefix,
      context: {
        headers: c.req.raw.headers,
        responseHeaders,
        signal: c.req.raw.signal,
      } satisfies RequestContext,
    });
    if (!matched) return next();
    const headers = new Headers(response.headers);
    for (const [key, value] of responseHeaders) headers.set(key, value);
    headers.set("cache-control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  });
}

export function listen(app: Hono) {
  const server = serve({
    fetch: app.fetch,
    port: Number(process.env.PORT ?? 3000),
    hostname: "0.0.0.0",
  });
  if ("requestTimeout" in server) server.requestTimeout = 15_000;
  if ("headersTimeout" in server) server.headersTimeout = 10_000;
  return server;
}
