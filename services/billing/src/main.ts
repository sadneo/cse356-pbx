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
import { broker, consume, startOutbox } from "@pbx/runtime/messaging";
import { catalogView, loadRateDecks, pricing } from "./catalog.ts";
import { accounts } from "./schema.ts";

const { sql, db } = await database("billing", fileURLToPath(new URL("./drizzle", import.meta.url)));
// Built once at startup: a price above a course ceiling stops the service instead of being served.
const catalog = catalogView(pricing, await loadRateDecks(new URL("./rates/", import.meta.url)));
const { connection, channel } = await broker();
startOutbox(sql, "billing", channel);
await consume(sql, "billing", connection, "billing.legs", async (tx, message) => {
  if (message.type !== "call.leg.ended") return;
  const c = message.payload;
  // Only placed external legs and incoming DID legs can carry usage charges.
  if (!c.external && !(c.direction === "incoming" && c.did !== null)) return;
  await tx`INSERT INTO billing.usage_legs
    (business_id, session_id, source, source_leg_id, direction, callee, did, external, vendor,
     answered_at, ended_at, answered_seconds, outcome)
    VALUES (${c.businessId}, ${c.sessionId}, ${c.source}, ${c.sourceLegId}, ${c.direction}, ${c.callee},
      ${c.did}, ${c.external}, ${c.vendor}, ${c.answeredAt}, ${c.endedAt}, ${c.answeredSeconds}, ${c.outcome})
    ON CONFLICT (source, source_leg_id) DO NOTHING`;
});

const implementer = implement(billingApi).$context<RequestContext>();
const base = implementer.use(databaseErrors);
const authenticated = implementer.middleware(async ({ context, next }) =>
  next({ context: { actor: await actor(context.headers) } }),
);

const router = implementer.router({
  catalog: base.catalog.handler(() => catalog),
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
