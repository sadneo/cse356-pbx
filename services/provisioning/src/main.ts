import { fileURLToPath } from "node:url";
import { and, asc, eq, ne } from "drizzle-orm";
import { implement } from "@orpc/server";
import { provisioningApi } from "@pbx/contracts/api";
import { actor } from "@pbx/runtime/auth";
import { database } from "@pbx/runtime/database";
import {
  createApp,
  databaseErrors,
  listen,
  mountApi,
  requiredEnv,
  type RequestContext,
} from "@pbx/runtime/http";
import { broker, startOutbox } from "@pbx/runtime/messaging";
import { didwwClient } from "./didww.ts";
import { numbers } from "./schema.ts";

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

const implementer = implement(provisioningApi).$context<RequestContext>();
const base = implementer.use(databaseErrors);
const authenticated = implementer.middleware(async ({ context, next }) =>
  next({ context: { actor: await actor(context.headers) } }),
);

const router = implementer.router({
  numbers: {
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

const app = createApp(sql);
mountApi(app, router);
listen(app);
