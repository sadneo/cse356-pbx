import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { implement, ORPCError } from "@orpc/server";
import { billingApi, billingRpc } from "@pbx/contracts/api";
import { actor } from "@pbx/runtime/auth";
import { database } from "@pbx/runtime/database";
import {
  createApp,
  databaseErrors,
  listen,
  mountApi,
  requireInternal,
  type RequestContext,
} from "@pbx/runtime/http";
import { broker, consume, startOutbox } from "@pbx/runtime/messaging";
import { catalogView, pricing, rateDecks } from "./catalog.ts";
import { accounts } from "./schema.ts";
import { cardService } from "./cards.ts";
import { invoiceService } from "./invoices.ts";
import { subscriptionService } from "./subscriptions.ts";
import { compensationService } from "./compensations.ts";
import { usageService } from "./usage.ts";
import { cycleService } from "./cycles.ts";
import { billingPolicyService } from "./policy.ts";

const { sql, db } = await database("billing", fileURLToPath(new URL("./drizzle", import.meta.url)));
const catalog = catalogView(pricing, rateDecks);
const billingInvoices = invoiceService(db);
const subscriptions = subscriptionService(db, billingInvoices);
const compensate = compensationService(db);
const usage = usageService(db);
const cycles = cycleService(db, billingInvoices);
const cards = cardService(db, (businessId) => cycles.wake(businessId));
const policy = billingPolicyService(db);
setInterval(() => {
  void policy.recover().catch(() => console.error("Billing policy scan failed"));
}, 5_000).unref();
setInterval(() => {
  void cycles.recover().catch(() => console.error("Billing cycle scan failed"));
}, 5_000).unref();
setInterval(() => {
  void usage.recover().catch(() => console.error("Usage recovery scan failed"));
}, 1_000).unref();
const { connection, channel } = await broker();
startOutbox(sql, "billing", channel);
await consume(sql, "billing", connection, "billing.businesses", async (tx, message) => {
  if (message.type !== "business.created") return;
  const b = message.payload;
  await tx`INSERT INTO billing.accounts (business_id, timezone, signed_up_at)
    VALUES (${b.businessId}, ${b.timezone}, ${b.signedUpAt})
    ON CONFLICT (business_id) DO UPDATE
      SET timezone = EXCLUDED.timezone, signed_up_at = EXCLUDED.signed_up_at
      WHERE billing.accounts.signed_up_at IS NULL`;
});
await consume(sql, "billing", connection, "billing.legs", async (tx, message) => {
  if (message.type !== "call.leg.ended") return;
  const c = message.payload;
  await tx`INSERT INTO billing.usage_legs
    (business_id, session_id, source, source_leg_id, direction, callee, did, external, vendor,
     answered_at, ended_at, answered_seconds, outcome, payload)
    VALUES (${c.businessId}, ${c.sessionId}, ${c.source}, ${c.sourceLegId}, ${c.direction}, ${c.callee},
      ${c.did}, ${c.external}, ${c.vendor}, ${c.answeredAt}, ${c.endedAt}, ${c.answeredSeconds}, ${c.outcome}, ${JSON.stringify(c)}::jsonb)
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
  usage: {
    summary: base.usage.summary
      .use(adminOnly)
      .handler(({ context }) => usage.summary(context.actor.businessId)),
    legs: base.usage.legs
      .use(adminOnly)
      .handler(({ context, input }) =>
        usage.list(context.actor.businessId, input.limit, input.offset),
      ),
  },
  subscriptions: {
    list: base.subscriptions.list
      .use(adminOnly)
      .handler(({ context }) => subscriptions.list(context.actor.businessId)),
    purchase: base.subscriptions.purchase.use(adminOnly).handler(({ input, context }) =>
      subscriptions.purchase({
        ...input,
        businessId: context.actor.businessId,
        resourceRef: null,
      }),
    ),
    update: base.subscriptions.update
      .use(adminOnly)
      .handler(({ input, context }) =>
        subscriptions.update(context.actor.businessId, input.id, input.renew),
      ),
  },
  invoices: {
    list: base.invoices.list
      .use(adminOnly)
      .handler(({ input, context }) =>
        billingInvoices.list(context.actor.businessId, input.limit, input.offset),
      ),
    get: base.invoices.get
      .use(adminOnly)
      .handler(({ input, context }) => billingInvoices.get(context.actor.businessId, input.id)),
    pay: base.invoices.pay
      .use(adminOnly)
      .handler(({ input, context }) => billingInvoices.collect(context.actor.businessId, input.id)),
  },
  card: {
    setup: base.card.setup
      .use(adminOnly)
      .handler(({ input, context }) => cards.setup(context.actor.businessId, input.requestId)),
    get: base.card.get.use(adminOnly).handler(({ context }) => cards.get(context.actor.businessId)),
    save: base.card.save
      .use(adminOnly)
      .handler(({ input, context }) => cards.save(context.actor.businessId, input.setupIntentId)),
  },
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
const internal = implement(billingRpc).$context<RequestContext>();
const trusted = internal.use(databaseErrors).use(({ context, next }) => {
  requireInternal(context.headers);
  return next();
});
mountApi(
  app,
  internal.router({
    activateNumberSubscription: trusted.activateNumberSubscription.handler(({ input }) =>
      subscriptions.activateNumber(input.businessId, input.subscriptionId, input.number),
    ),
    numberSubscription: trusted.numberSubscription.handler(({ input }) =>
      subscriptions.number(input.businessId, input.subscriptionId),
    ),
    compensateNumberPurchase: trusted.compensateNumberPurchase.handler(({ input }) =>
      compensate(input.businessId, input.purchaseId),
    ),
    resumeSubscription: trusted.resumeSubscription.handler(({ input }) =>
      subscriptions.resume(input.businessId, input.purchaseId),
    ),
    updateSubscriptionRenewal: trusted.updateSubscriptionRenewal.handler(({ input }) =>
      subscriptions.update(input.businessId, input.subscriptionId, input.renew, true),
    ),
    purchaseSubscription: trusted.purchaseSubscription.handler(({ input }) =>
      subscriptions.purchase(input),
    ),
    createInvoice: trusted.createInvoice.handler(({ input }) => billingInvoices.create(input)),
    collectInvoice: trusted.collectInvoice.handler(({ input }) =>
      billingInvoices.collect(input.businessId, input.invoiceId),
    ),
  }),
  "rpc",
);
listen(app);
