import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { ORPCError, os, type AnyRouter } from "@orpc/server";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { RPCHandler } from "@orpc/server/fetch";
import { timingSafeEqual } from "node:crypto";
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

export function requireInternal(headers: Headers) {
  if (
    !equalSecrets(headers.get("authorization") ?? "", `Bearer ${requiredEnv("INTERNAL_TOKEN")}`)
  ) {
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

export function createApp(sql?: Sql) {
  const app = new Hono();
  app.use("*", bodyLimit({ maxSize: 1024 * 1024 }));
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
    const contentType = c.req.header("content-type")?.split(";")[0];
    // Cookie-authenticated mutations must not accept cross-site HTML form submissions.
    if (
      c.req.path.startsWith("/api/") &&
      !["GET", "HEAD", "OPTIONS"].includes(c.req.method) &&
      contentType !== "application/json" &&
      (contentType !== undefined || (await c.req.raw.clone().arrayBuffer()).byteLength > 0)
    ) {
      return c.json({ message: "Use application/json" }, 415);
    }
    return next();
  });
  app.get("/healthz", (c) => c.json({ ok: true }));
  app.get("/readyz", async (c) => {
    if (sql) await sql`SELECT 1`;
    return c.json({ ok: true });
  });
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    if (error instanceof ORPCError)
      return Response.json({ message: error.message }, { status: error.status });
    console.error("request_failed", { name: error.name });
    return c.json({ message: "Internal server error" }, 500);
  });
  return app;
}

export function mountApi(app: Hono, router: AnyRouter, mode: "rest" | "rpc" = "rest") {
  const handler = mode === "rest" ? new OpenAPIHandler(router) : new RPCHandler(router);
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
