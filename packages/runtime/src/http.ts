import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { onError, ORPCError, os, type AnyRouter } from "@orpc/server";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { RPCHandler } from "@orpc/server/fetch";
import type { StandardHandlerOptions } from "@orpc/server/standard";
import { timingSafeEqual } from "node:crypto";
import { logger } from "./log.ts";
import type { Sql } from "./database.ts";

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

export interface RequestContext {
  headers: Headers;
  responseHeaders: Headers;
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
    throw error;
  }
});

let uploading = false;

export function createApp(
  sql?: Sql,
  uploads: Record<string, number> = {},
  authorizeUpload?: (path: string, headers: Headers) => Promise<void>,
) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.header("cache-control", "no-store");
    const origin = c.req.header("origin");
    if (
      origin &&
      !["GET", "HEAD", "OPTIONS"].includes(c.req.method) &&
      origin !== requiredEnv("PUBLIC_ORIGIN")
    ) {
      return c.json({ message: "Invalid origin" }, 403);
    }
    const upload = c.req.method === "POST" && Object.hasOwn(uploads, c.req.path);
    const type = c.req.header("content-type")?.split(";")[0]?.trim();
    const jsonMutation =
      c.req.path.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(c.req.method);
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
    if (uploading) {
      c.header("retry-after", "1");
      return c.json({ message: "Another upload is in progress" }, 503);
    }
    uploading = true;
    try {
      if (Number(c.req.header("content-length")) > limit)
        return c.json({ message: "Payload too large" }, 413);
      // Count actual bytes as well: Content-Length alone is not an upload trust boundary.
      const headers = new Headers(c.req.raw.headers);
      headers.delete("content-length");
      // oRPC file validation compares the exact type, so drop accepted MIME parameters.
      headers.set("content-type", "audio/wav");
      const reader = c.req.raw.body?.getReader();
      if (reader) {
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > limit) {
              await reader.cancel();
              return c.json({ message: "Payload too large" }, 413);
            }
            chunks.push(value);
          }
        } finally {
          reader.releaseLock();
        }
        const init: RequestInit = {
          headers,
          duplex: "half",
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(chunk);
              controller.close();
            },
          }),
        };
        c.req.raw = new Request(c.req.raw, init);
      }
      return await next();
    } finally {
      uploading = false;
    }
  });
  app.get("/healthz", (c) => c.json({ ok: true }));
  app.get("/readyz", async (c) => {
    if (sql) await sql`SELECT 1`;
    return c.json({ ok: true });
  });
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
      context: { headers: c.req.raw.headers, responseHeaders } satisfies RequestContext,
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
