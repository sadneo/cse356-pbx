import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Context } from "hono";
import { OpenAPIGenerator } from "@orpc/openapi";
import { ZodToJsonSchemaConverter } from "@orpc/zod/zod4";
import { publicApi } from "@pbx/contracts/api";
import { createApp, listen } from "@pbx/runtime/http";
import { gatewayConfig } from "./config.ts";

const spec = await new OpenAPIGenerator({
  schemaConverters: [new ZodToJsonSchemaConverter()],
}).generate(publicApi, {
  // The operator pricing console is internal tooling; keep it out of the published API.
  filter: ({ path }) => path[0] !== "operatorBilling",
  info: {
    title: "PBX API",
    version: "0.1.0",
    description:
      "Identity, extension provisioning, call history, greeting audio, recordings, voicemail, billing, phone number provisioning, and customer/provider support tickets. All monetary amounts use USD. Fields ending in Cents contain USD cents and may include fractional cents unless otherwise specified.",
  },
  servers: [{ url: "/api/v1" }],
  components: {
    securitySchemes: {
      sessionCookie: {
        type: "apiKey",
        in: "cookie",
        name: "pbx_session",
        description: "Browser session cookie set by login.",
      },
      sessionBearer: {
        type: "http",
        scheme: "bearer",
        description: "The same opaque session token returned by login, not a separate API key.",
      },
      operatorCookie: {
        type: "apiKey",
        in: "cookie",
        name: "pbx_operator_session",
        description: "Provider-only cookie set by operator login.",
      },
      operatorBearer: {
        type: "http",
        scheme: "bearer",
        description:
          "Operator session token returned by operator login; customer tokens are not accepted.",
      },
    },
  },
  security: [{ sessionCookie: [] }, { sessionBearer: [] }],
});

const gateway = gatewayConfig(process.env);
const app = createApp();
app.get("/openapi.json", (c) => c.json(spec));
app.use("*", async (c, next) => {
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "same-origin");
  c.header("content-security-policy", gateway.csp());
  await next();
});
const publicRoot = fileURLToPath(new URL("./public", import.meta.url));
app.get("/config.json", (c) => {
  c.header("cache-control", "no-store");
  return c.json(gateway.publicConfig);
});
const indexHtml = await readFile(new URL("./public/index.html", import.meta.url), "utf8");
// Ant Design inserts <style> elements at runtime; only those carrying this response's nonce apply.
const page = (c: Context) => {
  const nonce = randomBytes(16).toString("base64");
  c.header("content-security-policy", gateway.csp(`'self' 'nonce-${nonce}'`));
  return c.html(indexHtml.replaceAll("__CSP_NONCE__", nonce));
};
app.get("/", page);
app.get("/index.html", page);
app.get("*", serveStatic({ root: publicRoot }));
app.use("*", async (c) => {
  const path = c.req.path;
  if (/^\/(?:api|internal|assets)(?:\/|$)/.test(path) || path.split("/").at(-1)?.includes("."))
    return c.notFound();
  return page(c);
});
listen(app);
