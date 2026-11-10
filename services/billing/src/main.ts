import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { implement, ORPCError } from "@orpc/server";
import { billingApi } from "@pbx/contracts/api";
import { actor } from "@pbx/runtime/auth";
import { database } from "@pbx/runtime/database";
import {
  createApp,
  databaseErrors,
  listen,
  mountApi,
  type RequestContext,
} from "@pbx/runtime/http";
import { broker, startOutbox } from "@pbx/runtime/messaging";
import { accounts } from "./schema.ts";

const { sql, db } = await database("billing", fileURLToPath(new URL("./drizzle", import.meta.url)));
const { channel } = await broker();
startOutbox(sql, "billing", channel);

const implementer = implement(billingApi).$context<RequestContext>();
const base = implementer.use(databaseErrors);
const authenticated = implementer.middleware(async ({ context, next }) =>
  next({ context: { actor: await actor(context.headers) } }),
);

const router = implementer.router({
  account: base.account.use(authenticated).handler(async ({ context }) => {
    const [row] = await db
      .select({
        businessId: accounts.businessId,
        status: accounts.status,
        timezone: accounts.timezone,
      })
      .from(accounts)
      .where(eq(accounts.businessId, context.actor.businessId));
    if (!row) throw new ORPCError("NOT_FOUND", { message: "Billing account not provisioned" });
    return row;
  }),
});

const app = createApp(sql);
mountApi(app, router);
listen(app);
