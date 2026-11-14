import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, eq, inArray, ne, sql as expression } from "drizzle-orm";
import { implement, ORPCError } from "@orpc/server";
import type { Actor, CallFeatureSnapshot } from "@pbx/contracts";
import { pbxApi } from "@pbx/contracts/api";
import { database } from "@pbx/runtime/database";
import { billingClient, identityClient, paidActor, sipHa1 } from "@pbx/runtime/auth";
import {
  createApp,
  databaseErrors,
  listen,
  mountApi,
  requiredEnv,
  type RequestContext,
} from "@pbx/runtime/http";
import { broker, event, startOutbox } from "@pbx/runtime/messaging";
import { callFeatures, extensions, outbox } from "./schema.ts";

const { sql, db } = await database("pbx", fileURLToPath(new URL("./drizzle", import.meta.url)));
const { channel } = await broker();
startOutbox(sql, "pbx", channel);
const realm = requiredEnv("SIP_REALM");
const publicExtension = ({ sipHa1: _secret, ...row }: typeof extensions.$inferSelect) => row;

async function assignment(id: string | null | undefined, who: Actor): Promise<string | null> {
  if (!id) return null;
  const user = await identityClient().user({ id });
  if (user.businessId !== who.businessId)
    throw new ORPCError("BAD_REQUEST", { message: "User belongs to another business" });
  return id;
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Extensions and call features share one number space per business. The lock serializes claims
// across both tables, which unique constraints alone cannot do. Numberless features skip the check
// but still take the lock, so destination checks see a stable set of features.
async function claimNumber(
  tx: Transaction,
  businessId: string,
  number: string | null,
  selfId: string,
) {
  await tx.execute(
    expression`SELECT pg_advisory_xact_lock(hashtext('pbx.numbers'), hashtext(${businessId}))`,
  );
  if (number === null) return;
  const scope = (table: typeof extensions | typeof callFeatures) =>
    tx
      .select({ id: table.id })
      .from(table)
      .where(and(eq(table.businessId, businessId), eq(table.number, number), ne(table.id, selfId)));
  if ((await scope(extensions)).length || (await scope(callFeatures)).length)
    throw new ORPCError("CONFLICT", { message: `Number ${number} is already in use` });
}

// Destinations are internal numbers, extension voicemail boxes, or feature ids. Call after
// claimNumber (see the lock above).
async function requireDestinations(
  tx: Transaction,
  businessId: string,
  self: { id: string; number: string | null },
  targets: (string | null | undefined)[],
  extensionsOnly = false,
) {
  const wanted = [...new Set(targets.filter((target): target is string => !!target))];
  if (wanted.some((target) => target === self.id || target === self.number))
    throw new ORPCError("BAD_REQUEST", { message: "A destination cannot point at itself" });
  const numbers = wanted.filter((target) => /^\d+$/.test(target));
  const mailboxes = wanted.filter((target) => target.startsWith("vm:"));
  const ids = wanted.filter((target) => !/^\d+$/.test(target) && !target.startsWith("vm:"));
  const found = new Set<string>();
  if (numbers.length) {
    for (const table of extensionsOnly ? [extensions] : [extensions, callFeatures]) {
      const rows = await tx
        .select({ number: table.number })
        .from(table)
        .where(and(eq(table.businessId, businessId), inArray(table.number, numbers)));
      for (const row of rows) if (row.number) found.add(row.number);
    }
  }
  if (mailboxes.length && !extensionsOnly) {
    const rows = await tx
      .select({ number: extensions.number })
      .from(extensions)
      .where(
        and(
          eq(extensions.businessId, businessId),
          inArray(
            extensions.number,
            mailboxes.map((target) => target.slice(3)),
          ),
        ),
      );
    for (const row of rows) found.add(`vm:${row.number}`);
  }
  if (ids.length && !extensionsOnly) {
    const rows = await tx
      .select({ id: callFeatures.id })
      .from(callFeatures)
      .where(and(eq(callFeatures.businessId, businessId), inArray(callFeatures.id, ids)));
    for (const row of rows) found.add(row.id);
  }
  const missing = wanted.filter((target) => !found.has(target));
  if (missing.length)
    throw new ORPCError("BAD_REQUEST", {
      message: `Unknown ${extensionsOnly ? "member extension" : "destination"} ${missing.join(", ")}`,
    });
}

async function requireFeatureDestinations(
  tx: Transaction,
  businessId: string,
  self: { id: string; number: string | null },
  config: CallFeatureSnapshot["config"],
) {
  if (config.kind === "ring_group") {
    await requireDestinations(tx, businessId, self, [config.noAnswerDestination]);
    // Members are bridged back through Kamailio, which dials extensions by number.
    await requireDestinations(
      tx,
      businessId,
      self,
      config.members.map((member) => member.number),
      true,
    );
  } else {
    await requireDestinations(tx, businessId, self, [
      ...Object.values(config.entries),
      config.timeoutDestination,
      config.invalidDestination,
    ]);
  }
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
        await claimNumber(tx, businessId, input.number, id);
        await requireFeatureDestinations(
          tx,
          businessId,
          { id, number: input.number },
          input.config,
        );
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
        await claimNumber(tx, businessId, input.number, id);
        await requireFeatureDestinations(
          tx,
          businessId,
          { id, number: input.number },
          input.config,
        );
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
      await db.transaction(async (tx) => {
        const [row] = await tx
          .delete(callFeatures)
          .where(
            and(
              eq(callFeatures.id, input.id),
              eq(callFeatures.businessId, context.actor.businessId),
            ),
          )
          .returning();
        if (!row) throw new ORPCError("NOT_FOUND", { message: "Call feature not found" });
        await tx.insert(outbox).values(featureEvent({ ...row, revision: row.revision + 1 }, true));
      });
      return { ok: true as const };
    }),
  },
  softphone: base.softphone.use(authenticated).handler(async ({ context }) => {
    const who = context.actor;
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
      const created = await db.transaction(async (tx) => {
        await claimNumber(tx, context.actor.businessId, input.number, id);
        const { extensionLimit } = await billingClient().entitlements({
          businessId: context.actor.businessId,
        });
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
        await tx.insert(outbox).values(event("extension.upserted", row.id, row.revision, row));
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
      const updated = await db.transaction(async (tx) => {
        const [current] = await tx
          .select({ number: extensions.number })
          .from(extensions)
          .where(
            and(eq(extensions.id, input.id), eq(extensions.businessId, context.actor.businessId)),
          );
        if (!current) throw new ORPCError("NOT_FOUND", { message: "Extension not found" });
        await claimNumber(tx, context.actor.businessId, current.number, input.id);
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
        await tx.insert(outbox).values(event("extension.upserted", row.id, row.revision, row));
        return row;
      });
      return publicExtension(updated);
    }),
  },
});

const app = createApp(sql);
mountApi(app, router);
listen(app);
