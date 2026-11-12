import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Context } from "hono";
import { OpenAPIGenerator } from "@orpc/openapi";
import { ZodToJsonSchemaConverter } from "@orpc/zod/zod4";
import { publicApi } from "@pbx/contracts/api";
import { createApp, listen } from "@pbx/runtime/http";

const spec = await new OpenAPIGenerator({
  schemaConverters: [new ZodToJsonSchemaConverter()],
}).generate(publicApi, {
  info: {
    title: "PBX API",
    version: "0.1.0",
    description:
      "Initial identity, extension provisioning, and asynchronous call-history slice. Carrier purchasing, billing, IVR, and voicemail are not implemented in this workspace yet.",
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
    },
  },
  security: [{ sessionCookie: [] }, { sessionBearer: [] }],
});

const csp = (styles: string) =>
  `default-src 'self'; script-src 'self'; style-src ${styles}; connect-src 'self' wss: ws:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
const app = createApp();
app.get("/openapi.json", (c) => c.json(spec));
app.use("*", async (c, next) => {
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "same-origin");
  c.header("content-security-policy", csp("'self'"));
  await next();
});
const publicRoot = fileURLToPath(new URL("./public", import.meta.url));
const indexHtml = await readFile(new URL("./public/index.html", import.meta.url), "utf8");
// Ant Design inserts <style> elements at runtime; only those carrying this response's nonce apply.
const page = (c: Context) => {
  const nonce = randomBytes(16).toString("base64");
  c.header("content-security-policy", csp(`'self' 'nonce-${nonce}'`));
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
