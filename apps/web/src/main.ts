import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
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

const app = createApp();
app.get("/openapi.json", (c) => c.json(spec));
app.use("*", async (c, next) => {
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "same-origin");
  c.header(
    "content-security-policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' wss: ws:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  await next();
});
const publicRoot = fileURLToPath(new URL("./public", import.meta.url));
app.get("*", serveStatic({ root: publicRoot }));
app.use("*", async (c, next) => {
  const path = c.req.path;
  if (/^\/(?:api|internal|assets)(?:\/|$)/.test(path) || path.split("/").at(-1)?.includes("."))
    return c.notFound();
  return serveStatic({ root: publicRoot, path: "index.html" })(c, next);
});
listen(app);
