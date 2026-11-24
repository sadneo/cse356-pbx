import { fileURLToPath } from "node:url";
import { z } from "zod";
import { and, asc, eq, ne } from "drizzle-orm";
import { implement } from "@orpc/server";
import { provisioningApi, provisioningRpc } from "@pbx/contracts/api";
import { paidActor } from "@pbx/runtime/auth";
import { database } from "@pbx/runtime/database";
import {
  createApp,
  databaseErrors,
  listen,
  mountApi,
  requiredEnv,
  requireInternal,
  type RequestContext,
} from "@pbx/runtime/http";
import { broker, startOutbox } from "@pbx/runtime/messaging";
import { didwwClient } from "./didww.ts";
import { numbers } from "./schema.ts";
import { numberOrderService } from "./orders.ts";
import { numberLifecycleService } from "./lifecycle.ts";
import { numberDirectoryService } from "./directory.ts";
import { logger } from "@pbx/runtime/log";

const { sql, db } = await database(
  "provisioning",
  fileURLToPath(new URL("./drizzle", import.meta.url)),
);
const { channel } = await broker();
startOutbox(sql, "provisioning", channel);
const didww = didwwClient({
  baseUrl: requiredEnv("DIDWW_URL"),
  apiKey: requiredEnv("DIDWW_API_KEY"),
});
const orders = numberOrderService(db, didww);
const lifecycle = numberLifecycleService(db, didww);
const directory = numberDirectoryService(db);
// SCAN_INTERVAL_MS replaces the scan period; integration tests set it to avoid waiting on ticks.
setInterval(() => {
  void orders
    .recover()
    .catch((error: unknown) => logger.error({ err: error }, "Number recovery scan failed"));
  void lifecycle
    .recover()
    .catch((error: unknown) => logger.error({ err: error }, "Number lifecycle scan failed"));
}, z.coerce.number().int().positive().default(5_000).parse(process.env.SCAN_INTERVAL_MS)).unref();

const implementer = implement(provisioningApi).$context<RequestContext>();
const base = implementer.use(databaseErrors);
const authenticated = implementer.middleware(async ({ context, next }) =>
  next({ context: { actor: await paidActor(context.headers) } }),
);
const adminOnly = implementer.middleware(async ({ context, next }) =>
  next({ context: { actor: await paidActor(context.headers, true) } }),
);

const router = implementer.router({
  numbers: {
    release: base.numbers.release
      .use(adminOnly)
      .handler(({ input, context }) => lifecycle.release(context.actor.businessId, input.id)),
    purchase: base.numbers.purchase
      .use(adminOnly)
      .handler(({ input, context }) =>
        orders.purchase(context.actor.businessId, input.requestId, input.availableDidId),
      ),
    orders: {
      get: base.numbers.orders.get
        .use(adminOnly)
        .handler(({ input, context }) => orders.get(context.actor.businessId, input.id)),
    },
    available: base.numbers.available
      .use(authenticated)
      .handler(async ({ input }) => ({ items: await didww.searchAvailable(input) })),
    list: base.numbers.list.use(authenticated).handler(async ({ context }) => {
      const rows = await db
        .select({
          id: numbers.id,
          number: numbers.e164,
          kind: numbers.kind,
          status: numbers.status,
          createdAt: numbers.createdAt,
        })
        .from(numbers)
        .where(
          and(eq(numbers.businessId, context.actor.businessId), ne(numbers.status, "released")),
        )
        .orderBy(asc(numbers.createdAt), asc(numbers.id));
      return {
        items: rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
      };
    }),
  },
});

const internal = implement(provisioningRpc).$context<RequestContext>();
const trusted = internal.middleware(({ context, next }) => {
  requireInternal(context.headers);
  return next();
});
const internalRouter = internal
  .use(databaseErrors)
  .use(trusted)
  .router({
    ownedNumber: internal.ownedNumber.handler(({ input }) =>
      directory.ownedNumber(input.businessId, input.numberId),
    ),
  });

const app = createApp(sql);
mountApi(app, router);
mountApi(app, internalRouter, "rpc");
listen(app);
