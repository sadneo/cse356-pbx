import { fileURLToPath } from "node:url";
import { implement } from "@orpc/server";
import { billingApi, billingRpc } from "@pbx/contracts/api";
import { actor, identityClient } from "@pbx/runtime/auth";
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
import { broker, consume, startOutbox } from "@pbx/runtime/messaging";
import { catalogView, pricing, rateDecks } from "./catalog.ts";
import { Billing } from "./onboarding.ts";
import { createGateway } from "./gateway.ts";

const { sql, db } = await database("billing", fileURLToPath(new URL("./drizzle", import.meta.url)));
const billing = new Billing(
  db,
  createGateway(requiredEnv("STRIPE_API_URL"), requiredEnv("STRIPE_SECRET_KEY")),
  requiredEnv("STRIPE_PUBLIC_KEY"),
  (id) => identityClient().business({ id }),
);
const resume = () => billing.resume().catch(() => console.error("billing_resumer_failed"));
setInterval(resume, 15_000).unref();
void resume();
const catalog = catalogView(pricing, rateDecks);
const { connection, channel } = await broker();
startOutbox(sql, "billing", channel);
await consume(sql, "billing", connection, "billing.legs", async (tx, message) => {
  if (message.type !== "call.leg.ended") return;
  const c = message.payload;
  if (!c.external && !(c.direction === "incoming" && c.did !== null)) return;
  await tx`INSERT INTO billing.usage_legs
    (business_id, session_id, source, source_leg_id, direction, caller, callee, did, external, vendor,
     started_at, answered_at, ended_at, answered_seconds, outcome)
    VALUES (${c.businessId}, ${c.sessionId}, ${c.source}, ${c.sourceLegId}, ${c.direction}, ${c.caller}, ${c.callee},
      ${c.did}, ${c.external}, ${c.vendor}, ${c.startedAt}, ${c.answeredAt}, ${c.endedAt}, ${c.answeredSeconds}, ${c.outcome})
    ON CONFLICT (source, source_leg_id) DO NOTHING`;
});

const implementer = implement(billingApi).$context<RequestContext>();
const base = implementer.use(databaseErrors);
const authenticated = implementer.middleware(async ({ context, next }) =>
  next({ context: { actor: await actor(context.headers) } }),
);
const adminOnly = implementer.middleware(async ({ context, next }) =>
  next({ context: { actor: await actor(context.headers, true) } }),
);

const router = implementer.router({
  catalog: base.catalog.handler(() => catalog),
  account: base.account
    .use(authenticated)
    .handler(({ context }) => billing.account(context.actor.businessId)),
  setupIntents: {
    create: base.setupIntents.create
      .use(adminOnly)
      .handler(({ context, input }) => billing.setup(context.actor.businessId, input.replace)),
    complete: base.setupIntents.complete
      .use(adminOnly)
      .handler(({ context, input }) => billing.complete(context.actor.businessId, input.id)),
  },
});

const internal = implement(billingRpc).$context<RequestContext>();
const trusted = internal.middleware(({ context, next }) => {
  requireInternal(context.headers);
  return next();
});
const internalRouter = internal.use(trusted).router({
  status: internal.status.handler(async ({ input }) => ({
    status: await billing.accountStatus(input.businessId),
  })),
});

const app = createApp(sql);
mountApi(app, router);
mountApi(app, internalRouter, "rpc");
listen(app);
