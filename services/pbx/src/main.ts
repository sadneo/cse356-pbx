import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, eq, inArray, or, sql as expression } from "drizzle-orm";
import { implement, ORPCError } from "@orpc/server";
import type { Actor, CallFeatureSnapshot } from "@pbx/contracts";
import { pbxApi, pbxRpc } from "@pbx/contracts/api";
import { database, type Transaction } from "@pbx/runtime/database";
import {
  billingClient,
  billingLookupTimeout,
  identityClient,
  paidActor,
  provisioningClient,
  sipHa1,
} from "@pbx/runtime/auth";
import {
  createApp,
  databaseErrors,
  listen,
  mountApi,
  requiredEnv,
  requireInternal,
  type RequestContext,
} from "@pbx/runtime/http";
import { broker, event, startOutbox } from "@pbx/runtime/messaging";
import { callerBlocklists, callFeatures, extensions, numberRoutes, outbox } from "./schema.ts";
import { departureStatus } from "./departure.ts";

const { sql, db } = await database("pbx", fileURLToPath(new URL("./drizzle", import.meta.url)));
const { channel } = await broker();
// departure.ts reads past extension deletions from the outbox.
startOutbox(sql, "pbx", channel, { keepPublished: true });
const realm = requiredEnv("SIP_REALM");
const publicExtension = ({ sipHa1: _secret, ...row }: typeof extensions.$inferSelect) => row;

async function assignment(id: string | null | undefined, who: Actor): Promise<string | null> {
  if (!id) return null;
  const user = await identityClient().user({ id });
  if (user.businessId !== who.businessId)
    throw new ORPCError("BAD_REQUEST", { message: "User belongs to another business" });
  return id;
}

// Serializes configuration changes per business, so destination checks see a stable set of
// extensions and features.
async function lockBusiness(tx: Transaction, businessId: string) {
  await tx.execute(
    expression`SELECT pg_advisory_xact_lock(hashtext('pbx.numbers'), hashtext(${businessId}))`,
  );
}

// Destinations are extension numbers, extension voicemail boxes, feature ids, external numbers,
// or an IVR menu's repeat. Only the first three name something that must exist. Call after
// lockBusiness.
async function requireDestinations(
  tx: Transaction,
  businessId: string,
  self: { id: string; number?: string },
  targets: (string | null | undefined)[],
) {
  const wanted = [
    ...new Set(
      targets.filter(
        (target): target is string => !!target && target !== "repeat" && !target.startsWith("+"),
      ),
    ),
  ];
  if (wanted.some((target) => target === self.id || target === self.number))
    throw new ORPCError("BAD_REQUEST", { message: "A destination cannot point at itself" });
  const numbers = wanted.filter((target) => /^\d+$/.test(target));
  const mailboxes = wanted.filter((target) => target.startsWith("vm:"));
  const ids = wanted.filter((target) => !/^\d+$/.test(target) && !target.startsWith("vm:"));
  const found = new Set<string>();
  const extensionNumbers = [...numbers, ...mailboxes.map((target) => target.slice(3))];
  if (extensionNumbers.length) {
    const rows = await tx
      .select({ number: extensions.number })
      .from(extensions)
      .where(
        and(eq(extensions.businessId, businessId), inArray(extensions.number, extensionNumbers)),
      );
    for (const row of rows) found.add(row.number).add(`vm:${row.number}`);
  }
  if (ids.length) {
    const rows = await tx
      .select({ id: callFeatures.id })
      .from(callFeatures)
      .where(and(eq(callFeatures.businessId, businessId), inArray(callFeatures.id, ids)));
    for (const row of rows) found.add(row.id);
  }
  const missing = wanted.filter((target) => !found.has(target));
  if (missing.length)
    throw new ORPCError("BAD_REQUEST", {
      message: `Unknown destination ${missing.join(", ")}`,
    });
}

function featureDestinations(config: CallFeatureSnapshot["config"]) {
  switch (config.kind) {
    case "ring_group":
      return [config.noAnswerDestination, ...config.members.map((member) => member.number)];
    case "ivr_menu":
      return [
        ...Object.values(config.entries),
        config.timeoutDestination,
        config.invalidDestination,
      ];
    case "schedule":
      return [config.openDestination, config.closedDestination];
  }
}

/** Feature settings without routes to `targets`: members and digits drop out, actions hang up. */
function withoutTargets(
  config: CallFeatureSnapshot["config"],
  targets: string[],
): CallFeatureSnapshot["config"] {
  const clear = (destination: string | null) =>
    destination !== null && targets.includes(destination) ? null : destination;
  switch (config.kind) {
    case "ring_group":
      return {
        ...config,
        members: config.members.filter((member) => !targets.includes(member.number)),
        noAnswerDestination: clear(config.noAnswerDestination),
      };
    case "ivr_menu":
      return {
        ...config,
        entries: Object.fromEntries(
          Object.entries(config.entries).filter(([, destination]) => clear(destination) !== null),
        ),
        timeoutDestination: clear(config.timeoutDestination),
        invalidDestination: clear(config.invalidDestination),
      };
    case "schedule":
      return {
        ...config,
        openDestination: clear(config.openDestination),
        closedDestination: clear(config.closedDestination),
      };
  }
}

// Removes every route to a deleted extension or feature and publishes each changed snapshot.
// Call after lockBusiness.
async function clearReferences(tx: Transaction, businessId: string, targets: string[]) {
  const forwarding = await tx
    .select()
    .from(extensions)
    .where(
      and(
        eq(extensions.businessId, businessId),
        or(
          inArray(extensions.forwardAlways, targets),
          inArray(extensions.forwardBusy, targets),
          inArray(extensions.forwardNoAnswer, targets),
        ),
      ),
    );
  for (const extension of forwarding) {
    const changes: Partial<typeof extensions.$inferInsert> = {};
    for (const key of ["forwardAlways", "forwardBusy", "forwardNoAnswer"] as const)
      if (targets.includes(extension[key] ?? "")) changes[key] = null;
    const [row] = await tx
      .update(extensions)
      .set({ ...changes, revision: expression`${extensions.revision} + 1` })
      .where(eq(extensions.id, extension.id))
      .returning();
    await tx
      .insert(outbox)
      .values(event("extension.upserted", row!.id, row!.revision, { ...row!, deleted: false }));
  }
  const features = await tx
    .select()
    .from(callFeatures)
    .where(eq(callFeatures.businessId, businessId));
  for (const feature of features) {
    if (!featureDestinations(feature.config).some((target) => target && targets.includes(target)))
      continue;
    const [row] = await tx
      .update(callFeatures)
      .set({
        config: withoutTargets(feature.config, targets),
        revision: expression`${callFeatures.revision} + 1`,
      })
      .where(eq(callFeatures.id, feature.id))
      .returning();
    await tx.insert(outbox).values(featureEvent(row!));
  }
  const routes = await tx
    .update(numberRoutes)
    .set({ destination: null, revision: expression`${numberRoutes.revision} + 1` })
    .where(and(eq(numberRoutes.businessId, businessId), inArray(numberRoutes.destination, targets)))
    .returning();
  for (const row of routes)
    await tx.insert(outbox).values(event("number_route.upserted", row.id, row.revision, row));
}

const featureEvent = (row: typeof callFeatures.$inferSelect, deleted = false) =>
  event("call_feature.upserted", row.id, row.revision, { ...row, deleted });

const implementer = implement(pbxApi).$context<RequestContext>();
const base = implementer.use(databaseErrors);
const authenticated = implementer.middleware(async ({ context, next }) =>
  next({ context: { actor: await paidActor(context.headers) } }),
);
const adminOnly = implementer.middleware(async ({ context, next }) =>
  next({ context: { actor: await paidActor(context.headers, true) } }),
);

const router = implementer.router({
  callerBlocklist: {
    get: base.callerBlocklist.get.use(authenticated).handler(async ({ context }) => {
      const businessId = context.actor.businessId;
      const [row] = await db
        .select()
        .from(callerBlocklists)
        .where(eq(callerBlocklists.businessId, businessId));
      return row ?? { businessId, numbers: [], revision: 0 };
    }),
    update: base.callerBlocklist.update.use(adminOnly).handler(async ({ input, context }) => {
      const businessId = context.actor.businessId;
      const numbers = [...new Set(input.numbers)].sort();
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(callerBlocklists)
          .values({ businessId, numbers, revision: 1 })
          .onConflictDoUpdate({
            target: callerBlocklists.businessId,
            set: { numbers, revision: expression`${callerBlocklists.revision} + 1` },
          })
          .returning();
        if (!row) throw new Error("Caller blocklist upsert returned no row");
        await tx
          .insert(outbox)
          .values(event("caller_blocklist.upserted", businessId, row.revision, row));
        return row;
      });
    }),
  },
  numberRoutes: {
    list: base.numberRoutes.list
      .use(authenticated)
      .handler(async ({ context }) =>
        db.select().from(numberRoutes).where(eq(numberRoutes.businessId, context.actor.businessId)),
      ),
    set: base.numberRoutes.set.use(adminOnly).handler(async ({ input, context }) => {
      const businessId = context.actor.businessId;
      await provisioningClient().ownedNumber({ businessId, numberId: input.id });
      return db.transaction(async (tx) => {
        await lockBusiness(tx, businessId);
        await requireDestinations(tx, businessId, { id: input.id }, [input.destination]);
        // A resold number may still carry its previous owner's route; ownership was just checked.
        const [row] = await tx
          .insert(numberRoutes)
          .values({ id: input.id, businessId, destination: input.destination })
          .onConflictDoUpdate({
            target: numberRoutes.id,
            set: {
              businessId,
              destination: input.destination,
              revision: expression`${numberRoutes.revision} + 1`,
            },
          })
          .returning();
        if (!row) throw new Error("Number route upsert returned no row");
        await tx.insert(outbox).values(event("number_route.upserted", row.id, row.revision, row));
        return row;
      });
    }),
  },
  callFeatures: {
    list: base.callFeatures.list
      .use(authenticated)
      .handler(async ({ context }) =>
        db.select().from(callFeatures).where(eq(callFeatures.businessId, context.actor.businessId)),
      ),
    create: base.callFeatures.create.use(adminOnly).handler(async ({ input, context }) => {
      const businessId = context.actor.businessId;
      const id = randomUUID();
      return db.transaction(async (tx) => {
        await lockBusiness(tx, businessId);
        await requireDestinations(tx, businessId, { id }, featureDestinations(input.config));
        const [row] = await tx
          .insert(callFeatures)
          .values({ id, businessId, ...input })
          .returning();
        if (!row) throw new Error("Call feature insert returned no row");
        await tx.insert(outbox).values(featureEvent(row));
        return row;
      });
    }),
    update: base.callFeatures.update.use(adminOnly).handler(async ({ input, context }) => {
      const businessId = context.actor.businessId;
      const { id, ...changes } = input;
      return db.transaction(async (tx) => {
        await lockBusiness(tx, businessId);
        await requireDestinations(tx, businessId, { id }, featureDestinations(input.config));
        const [row] = await tx
          .update(callFeatures)
          .set({ ...changes, revision: expression`${callFeatures.revision} + 1` })
          .where(and(eq(callFeatures.id, id), eq(callFeatures.businessId, businessId)))
          .returning();
        if (!row) throw new ORPCError("NOT_FOUND", { message: "Call feature not found" });
        await tx.insert(outbox).values(featureEvent(row));
        return row;
      });
    }),
    delete: base.callFeatures.delete.use(adminOnly).handler(async ({ input, context }) => {
      const businessId = context.actor.businessId;
      await db.transaction(async (tx) => {
        await lockBusiness(tx, businessId);
        const [row] = await tx
          .delete(callFeatures)
          .where(and(eq(callFeatures.id, input.id), eq(callFeatures.businessId, businessId)))
          .returning();
        if (!row) throw new ORPCError("NOT_FOUND", { message: "Call feature not found" });
        await clearReferences(tx, businessId, [input.id]);
        await tx.insert(outbox).values(featureEvent({ ...row, revision: row.revision + 1 }, true));
      });
      return { ok: true as const };
    }),
  },
  softphone: base.softphone.use(authenticated).handler(async ({ context }) => {
    const who = context.actor;
    // SIP credentials would let a read-only viewer place calls as the business.
    if (who.readOnly)
      throw new ORPCError("FORBIDDEN", { message: "Read-only view: softphone is disabled" });
    const [extension] = await db
      .select()
      .from(extensions)
      .where(
        and(
          eq(extensions.businessId, who.businessId),
          eq(extensions.assignedUserId, who.userId),
          eq(extensions.enabled, true),
        ),
      );
    if (!extension) throw new ORPCError("NOT_FOUND", { message: "No enabled extension assigned" });
    return {
      extensionId: extension.id,
      number: extension.number,
      displayName: extension.displayName,
      sipUsername: extension.sipUsername,
      realm,
      authorizationHa1: extension.sipHa1,
      wsUrl: requiredEnv("SIP_WS_URL"),
    };
  }),
  extensions: {
    list: base.extensions.list.use(authenticated).handler(async ({ context }) => {
      return (
        await db
          .select()
          .from(extensions)
          .where(eq(extensions.businessId, context.actor.businessId))
      ).map(publicExtension);
    }),
    create: base.extensions.create.use(adminOnly).handler(async ({ input, context }) => {
      const assignedUserId = await assignment(input.assignedUserId, context.actor);
      const id = randomUUID();
      const sipUsername = `e_${id.replaceAll("-", "")}`;
      const sipPassword = randomBytes(24).toString("base64url");
      // Asked before the transaction so a slow Billing holds no connection or business lock.
      const { extensionLimit } = await billingClient(billingLookupTimeout).entitlements({
        businessId: context.actor.businessId,
      });
      const created = await db.transaction(async (tx) => {
        await lockBusiness(tx, context.actor.businessId);
        const [existing] = await tx
          .select({ count: expression<number>`count(*)::int` })
          .from(extensions)
          .where(eq(extensions.businessId, context.actor.businessId));
        if (existing!.count >= extensionLimit)
          throw new ORPCError("CONFLICT", {
            message: "Purchase additional extension capacity first",
          });
        const [row] = await tx
          .insert(extensions)
          .values({
            id,
            businessId: context.actor.businessId,
            number: input.number,
            displayName: input.displayName,
            assignedUserId,
            sipUsername,
            sipHa1: sipHa1(sipUsername, realm, sipPassword),
          })
          .returning();
        if (!row) throw new Error("Extension insert returned no row");
        await tx
          .insert(outbox)
          .values(event("extension.upserted", row.id, row.revision, { ...row, deleted: false }));
        return row;
      });
      return {
        ...publicExtension(created),
        sipPassword,
        realm,
        provisioningStatus: "pending" as const,
      };
    }),
    update: base.extensions.update.use(adminOnly).handler(async ({ input, context }) => {
      const changes: Partial<typeof extensions.$inferInsert> = {};
      if (input.displayName !== undefined) changes.displayName = input.displayName;
      if (input.enabled !== undefined) changes.enabled = input.enabled;
      if (input.assignedUserId !== undefined)
        changes.assignedUserId = await assignment(input.assignedUserId, context.actor);
      for (const key of ["forwardAlways", "forwardBusy", "forwardNoAnswer"] as const)
        if (input[key] !== undefined) changes[key] = input[key];
      if (input.simultaneousNumbers !== undefined)
        changes.simultaneousNumbers = input.simultaneousNumbers;
      const updated = await db.transaction(async (tx) => {
        const [current] = await tx
          .select({ number: extensions.number })
          .from(extensions)
          .where(
            and(eq(extensions.id, input.id), eq(extensions.businessId, context.actor.businessId)),
          );
        if (!current) throw new ORPCError("NOT_FOUND", { message: "Extension not found" });
        await lockBusiness(tx, context.actor.businessId);
        await requireDestinations(
          tx,
          context.actor.businessId,
          { id: input.id, number: current.number },
          [input.forwardAlways, input.forwardBusy, input.forwardNoAnswer],
        );
        const [row] = await tx
          .update(extensions)
          .set({ ...changes, revision: expression`${extensions.revision} + 1` })
          .where(
            and(eq(extensions.id, input.id), eq(extensions.businessId, context.actor.businessId)),
          )
          .returning();
        if (!row) throw new ORPCError("NOT_FOUND", { message: "Extension not found" });
        await tx
          .insert(outbox)
          .values(event("extension.upserted", row.id, row.revision, { ...row, deleted: false }));
        return row;
      });
      return publicExtension(updated);
    }),
    delete: base.extensions.delete.use(adminOnly).handler(async ({ input, context }) => {
      const businessId = context.actor.businessId;
      await db.transaction(async (tx) => {
        await lockBusiness(tx, businessId);
        const [current] = await tx
          .select({ number: extensions.number })
          .from(extensions)
          .where(and(eq(extensions.id, input.id), eq(extensions.businessId, businessId)));
        if (!current) throw new ORPCError("NOT_FOUND", { message: "Extension not found" });
        await clearReferences(tx, businessId, [current.number, `vm:${current.number}`]);
        const [row] = await tx
          .delete(extensions)
          .where(and(eq(extensions.id, input.id), eq(extensions.businessId, businessId)))
          .returning();
        // The tombstone disables the SIP identity and mailbox downstream.
        await tx.insert(outbox).values(
          event("extension.upserted", row!.id, row!.revision + 1, {
            ...row!,
            enabled: false,
            deleted: true,
            revision: row!.revision + 1,
          }),
        );
        const [remaining] = await tx
          .select({ id: extensions.id })
          .from(extensions)
          .where(eq(extensions.businessId, businessId))
          .limit(1);
        if (!remaining)
          await tx.insert(outbox).values(event("business.departed", businessId, 1, { businessId }));
      });
      return { ok: true as const };
    }),
  },
});

const app = createApp();
mountApi(app, router);
const internal = implement(pbxRpc).$context<RequestContext>();
mountApi(
  app,
  internal
    .use(databaseErrors)
    .use(({ context, next }) => {
      requireInternal(context.headers);
      return next();
    })
    .router({
      departureStatus: internal.departureStatus.handler(({ input }) =>
        departureStatus(db, input.businessId),
      ),
    }),
  "rpc",
);
listen(app);
