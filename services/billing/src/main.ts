import { fileURLToPath } from "node:url";
import { implement } from "@orpc/server";
import { billingApi, billingRpc, operatorBillingApi } from "@pbx/contracts/api";
import { actor, identityClient, requireOperator } from "@pbx/runtime/auth";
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
import { catalogView, rateDecks } from "./catalog.ts";
import { fetchCompetitors } from "./competitors.ts";
import { currentPrices, priceListView, savePrices } from "./prices.ts";
import { Billing } from "./onboarding.ts";
import { createGateway } from "./gateway.ts";
import { invoiceService } from "./invoices.ts";
import { subscriptionService } from "./subscriptions.ts";
import { compensationService } from "./compensations.ts";
import { usageService } from "./usage.ts";
import { cycleService } from "./cycles.ts";
import { billingPolicyService } from "./policy.ts";
import { scanRunner, type BillingScan } from "./scans.ts";
import { logger } from "@pbx/runtime/log";

// The worker (one replica) runs the scheduled scans; API replicas run none.
const worker = process.argv.includes("--worker");
// Four concurrent scan sessions leave five connections for domain transactions.
const { sql, db } = await database(
  "billing",
  fileURLToPath(new URL("./drizzle", import.meta.url)),
  { max: worker ? 9 : 5 },
);
const runScan = scanRunner(sql);
const billing = new Billing(
  db,
  createGateway(requiredEnv("STRIPE_API_URL"), requiredEnv("STRIPE_SECRET_KEY")),
  requiredEnv("STRIPE_PUBLIC_KEY"),
  (id) => identityClient().business({ id }),
  undefined,
  (businessId) => policy.refresh(businessId),
);
const billingInvoices = invoiceService(db, (businessId, id) => billing.complete(businessId, id));
const subscriptions = subscriptionService(db, billingInvoices);
const compensate = compensationService(db);
const usage = usageService(db);
const cycles = cycleService(db, billingInvoices);
const policy = billingPolicyService(db);
function schedule(name: BillingScan, interval: number, work: () => Promise<void>) {
  const tick = () =>
    runScan(name, work).catch((error: unknown) =>
      logger.error({ err: error, scan: name }, "Billing scheduled scan failed"),
    );
  setInterval(() => {
    void tick();
  }, interval).unref();
  void tick();
}
if (worker) {
  schedule("policy", 5_000, policy.recover);
  schedule("cycles", 5_000, cycles.recover);
  schedule("usage", 1_000, usage.recover);
  schedule("onboarding", 15_000, () => billing.resume());
}
const { connection, channel } = await broker();
startOutbox(sql, "billing", channel);
await consume(sql, "billing", connection, "billing.legs", async (tx, c) => {
  const [leg] = await tx`INSERT INTO billing.usage_legs
    (business_id, session_id, source, source_leg_id, direction, caller, callee, did, external, vendor,
     started_at, answered_at, ended_at, answered_seconds, outcome, payload)
    VALUES (${c.businessId}, ${c.sessionId}, ${c.source}, ${c.sourceLegId}, ${c.direction}, ${c.caller}, ${c.callee},
      ${c.did}, ${c.external}, ${c.vendor}, ${c.startedAt}, ${c.answeredAt}, ${c.endedAt}, ${c.answeredSeconds}, ${c.outcome}, ${JSON.stringify(c)}::jsonb)
    ON CONFLICT (source, source_leg_id) DO NOTHING
    RETURNING id`;
  // Rate right away after commit; a leg left pending by an error or busy account goes to the scan.
  return leg ? () => usage.rate(leg.id as string, "2s") : undefined;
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
      subscriptions.purchase(
        {
          ...input,
          businessId: context.actor.businessId,
          resourceRef: null,
        },
        { authenticate: true },
      ),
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
      .handler(({ input, context }) =>
        billingInvoices.collect(context.actor.businessId, input.id, { authenticate: true }),
      ),
  },

  catalog: base.catalog.handler(async () =>
    catalogView((await currentPrices(db)).prices, rateDecks),
  ),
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

const operatorImplementer = implement(operatorBillingApi).$context<RequestContext>();
const operator = operatorImplementer
  .use(databaseErrors)
  .use(({ context, next }) => requireOperator(context.headers).then(() => next()));
const operatorRouter = operatorImplementer.router({
  operatorBilling: {
    prices: {
      get: operator.operatorBilling.prices.get.handler(async () =>
        priceListView(await currentPrices(db)),
      ),
      update: operator.operatorBilling.prices.update.handler(async ({ input }) =>
        priceListView(await savePrices(db, input.expectedVersion, input.prices, "operator")),
      ),
    },
    competitors: operator.operatorBilling.competitors.handler(() => fetchCompetitors()),
  },
});

const internal = implement(billingRpc).$context<RequestContext>();
const trusted = internal.middleware(({ context, next }) => {
  requireInternal(context.headers);
  return next();
});
const internalRouter = internal
  .use(databaseErrors)
  .use(trusted)
  .router({
    entitlements: internal.entitlements.handler(({ input }) =>
      subscriptions.entitlements(input.businessId),
    ),
    activateNumberSubscription: internal.activateNumberSubscription.handler(({ input }) =>
      subscriptions.activateNumber(input.businessId, input.subscriptionId, input.number),
    ),
    numberSubscription: internal.numberSubscription.handler(({ input }) =>
      subscriptions.number(input.businessId, input.subscriptionId),
    ),
    compensateNumberPurchase: internal.compensateNumberPurchase.handler(({ input }) =>
      compensate(input.businessId, input.purchaseId),
    ),
    resumeSubscription: internal.resumeSubscription.handler(({ input }) =>
      subscriptions.resume(input.businessId, input.purchaseId),
    ),
    updateSubscriptionRenewal: internal.updateSubscriptionRenewal.handler(({ input }) =>
      subscriptions.update(input.businessId, input.subscriptionId, input.renew, true),
    ),
    purchaseSubscription: internal.purchaseSubscription.handler(({ input }) =>
      subscriptions.purchase(input),
    ),
    createInvoice: internal.createInvoice.handler(({ input }) => billingInvoices.create(input)),
    collectInvoice: internal.collectInvoice.handler(({ input }) =>
      billingInvoices.collect(input.businessId, input.invoiceId),
    ),
    status: internal.status.handler(async ({ input }) => ({
      status: await billing.accountStatus(input.businessId),
    })),
  });

const app = createApp(sql);
mountApi(app, router);
mountApi(app, operatorRouter);
mountApi(app, internalRouter, "rpc");
listen(app);
