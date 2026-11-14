import { createHash } from "node:crypto";
import { and, asc, desc, eq, getTableColumns, isNull, lt, sql } from "drizzle-orm";
import { implement, ORPCError } from "@orpc/server";
import type { Actor, ExtensionSnapshot } from "@pbx/contracts";
import {
  callsApi,
  id as uuid,
  internalBusinessInput,
  internalMailboxListInput,
  internalVoicemailInput,
  voicemailPatchInput,
} from "@pbx/contracts/api";
import { paidActor } from "@pbx/runtime/auth";
import { requireInternal, type createApp, type RequestContext } from "@pbx/runtime/http";
import {
  afterCursor,
  assetResponse,
  discardAsset,
  mediaCursor,
  nextCursor,
  readyGreeting,
  storeAsset,
  type Db,
  type Deps,
} from "./assets.ts";
import { audioAssets, voicemailMailboxes, voicemailMessages } from "./schema.ts";

type Folder = (typeof voicemailMessages.$inferSelect)["folder"];
type Patch = ReturnType<typeof voicemailPatchInput.parse>;
const notFound = () => new ORPCError("NOT_FOUND", { message: "Voicemail not found" });
function parse<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  value: unknown,
): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new ORPCError("BAD_REQUEST", { message: "Invalid voicemail input" });
  return result.data;
}
const messages = (db: Db) =>
  db
    .select({
      id: voicemailMessages.id,
      caller: voicemailMessages.caller,
      sessionId: voicemailMessages.sessionId,
      receivedAt: voicemailMessages.receivedAt,
      folder: voicemailMessages.folder,
      heardAt: voicemailMessages.heardAt,
      durationMs: audioAssets.durationMs,
    })
    .from(voicemailMessages)
    .innerJoin(audioAssets, eq(audioAssets.id, voicemailMessages.assetId));
const item = ({ heardAt, ...r }: Awaited<ReturnType<typeof messages>>[number]) => ({
  ...r,
  receivedAt: new Date(r.receivedAt).toISOString(),
  heard: heardAt !== null,
});
export function mailboxUpsert(db: Db, c: ExtensionSnapshot) {
  const fields = {
    extensionNumber: c.number,
    displayName: c.displayName,
    assignedUserId: c.assignedUserId,
    enabled: c.enabled,
    revision: c.revision,
  };
  return db
    .insert(voicemailMailboxes)
    .values({ id: c.id, businessId: c.businessId, ...fields })
    .onConflictDoUpdate({
      target: voicemailMailboxes.id,
      set: fields,
      setWhere: and(
        lt(voicemailMailboxes.revision, c.revision),
        eq(voicemailMailboxes.businessId, c.businessId),
      )!,
    });
}
const mailboxWhere = (business: string, id: string) =>
  and(eq(voicemailMailboxes.id, id), eq(voicemailMailboxes.businessId, business));
const canAccess = (row: { assignedUserId: string | null } | undefined, who?: Actor) =>
  row && (!who || who.role === "admin" || row.assignedUserId === who.userId);
async function mailbox(db: Db, business: string, id: string, who?: Actor) {
  const [row] = await db.select().from(voicemailMailboxes).where(mailboxWhere(business, id));
  if (!canAccess(row, who)) throw notFound();
  return row!;
}
async function messageAccess(deps: Deps, business: string, id: string, who?: Actor) {
  const [row] = await deps.db
    .select({ mailboxId: voicemailMessages.mailboxId })
    .from(voicemailMessages)
    .where(liveMessage(business, id));
  if (!row) throw notFound();
  await mailbox(deps.db, business, row.mailboxId, who);
}
const liveMessage = (business: string, id: string) =>
  and(
    eq(voicemailMessages.id, id),
    eq(voicemailMessages.businessId, business),
    isNull(voicemailMessages.deletedAt),
  );
async function deleteMessage(deps: Deps, business: string, id: string) {
  await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select({ assetId: voicemailMessages.assetId, deletedAt: voicemailMessages.deletedAt })
      .from(voicemailMessages)
      .where(and(eq(voicemailMessages.id, id), eq(voicemailMessages.businessId, business)))
      .for("update");
    if (!row) throw notFound();
    if (row.deletedAt) return;
    await tx
      .update(voicemailMessages)
      .set({ assetId: null, deletedAt: sql`now()` })
      .where(eq(voicemailMessages.id, id));
    // voicemail_live_asset guarantees an asset while deleted_at is null.
    await discardAsset(tx, row.assetId!);
  });
}
export async function listMessages(
  deps: Deps,
  business: string,
  mailboxId: string,
  folder: Folder,
  cursorValue: string | undefined,
  limit: number,
  order: "asc" | "desc",
) {
  const cursor = mediaCursor(cursorValue),
    by = order === "asc" ? asc : desc;
  const rows = await messages(deps.db)
    .where(
      and(
        eq(voicemailMessages.businessId, business),
        eq(voicemailMessages.mailboxId, mailboxId),
        eq(voicemailMessages.folder, folder),
        eq(audioAssets.status, "ready"),
        afterCursor(voicemailMessages.receivedAt, voicemailMessages.id, cursor, order),
      ),
    )
    .orderBy(by(voicemailMessages.receivedAt), by(voicemailMessages.id))
    .limit(limit + 1);
  return {
    items: rows.slice(0, limit).map(item),
    nextCursor: nextCursor(rows, limit, rows[Math.min(rows.length, limit) - 1]?.receivedAt ?? ""),
  };
}
export async function updateMessage(deps: Deps, business: string, id: string, patch: Patch) {
  const where = liveMessage(business, id);
  return deps.db.transaction(async (tx) => {
    const [updated] = await tx
      .update(voicemailMessages)
      .set({
        ...(patch.folder === undefined ? {} : { folder: patch.folder }),
        ...(patch.heard === undefined
          ? {}
          : { heardAt: patch.heard ? sql`coalesce(${voicemailMessages.heardAt}, now())` : null }),
      })
      .where(where)
      .returning({ id: voicemailMessages.id });
    if (!updated) throw notFound();
    const [row] = await messages(tx).where(where);
    return item(row!);
  });
}
async function content(deps: Deps, business: string, id: string, signal: AbortSignal) {
  const [row] = await deps.db
    .select({ id: audioAssets.id, objectKey: audioAssets.objectKey })
    .from(voicemailMessages)
    .innerJoin(audioAssets, eq(audioAssets.id, voicemailMessages.assetId))
    .where(
      and(
        eq(voicemailMessages.id, id),
        eq(voicemailMessages.businessId, business),
        isNull(voicemailMessages.deletedAt),
        eq(audioAssets.status, "ready"),
      ),
    );
  if (!row) throw notFound();
  return assetResponse(deps.store, row, signal);
}
export function voicemailHandlers(deps: Deps) {
  const base = implement(callsApi).$context<RequestContext>();
  return {
    mailboxes: {
      list: base.mailboxes.list.handler(async ({ context }) => {
        const who = await paidActor(context.headers);
        const count = (folder: Folder) =>
          deps.db.$count(
            voicemailMessages,
            and(
              eq(voicemailMessages.mailboxId, voicemailMailboxes.id),
              eq(voicemailMessages.folder, folder),
              isNull(voicemailMessages.deletedAt),
            ),
          );
        return deps.db
          .select({
            id: voicemailMailboxes.id,
            extensionNumber: voicemailMailboxes.extensionNumber,
            displayName: voicemailMailboxes.displayName,
            greetingAssetId: voicemailMailboxes.greetingAssetId,
            newCount: count("new"),
            savedCount: count("saved"),
          })
          .from(voicemailMailboxes)
          .where(
            and(
              eq(voicemailMailboxes.businessId, who.businessId),
              who.role === "admin" ? undefined : eq(voicemailMailboxes.assignedUserId, who.userId),
            ),
          )
          .orderBy(voicemailMailboxes.extensionNumber, voicemailMailboxes.id);
      }),
      update: base.mailboxes.update.handler(async ({ input, context }) => {
        const who = await paidActor(context.headers);
        await deps.db.transaction(async (tx) => {
          if (input.greetingAssetId) {
            const [asset] = await tx
              .select({ id: audioAssets.id })
              .from(audioAssets)
              .where(readyGreeting(who.businessId, input.greetingAssetId))
              .for("update");
            if (!asset) {
              await mailbox(tx, who.businessId, input.id, who);
              throw new ORPCError("BAD_REQUEST", {
                message: "Greeting must be a ready business greeting",
              });
            }
          }
          const [box] = await tx
            .select()
            .from(voicemailMailboxes)
            .where(mailboxWhere(who.businessId, input.id))
            .for("update");
          if (!canAccess(box, who)) throw notFound();
          await tx
            .update(voicemailMailboxes)
            .set({ greetingAssetId: input.greetingAssetId })
            .where(mailboxWhere(who.businessId, input.id));
        });
        return { ok: true };
      }),
      messages: base.mailboxes.messages.handler(async ({ input, context }) => {
        const who = await paidActor(context.headers);
        await mailbox(deps.db, who.businessId, input.id, who);
        return listMessages(
          deps,
          who.businessId,
          input.id,
          input.folder,
          input.cursor,
          input.limit,
          "desc",
        );
      }),
    },
    voicemailMessages: {
      content: base.voicemailMessages.content.handler(() => {
        throw notFound();
      }),
      update: base.voicemailMessages.update.handler(async ({ input, context }) => {
        const who = await paidActor(context.headers);
        await messageAccess(deps, who.businessId, input.id, who);
        const patch = parse(voicemailPatchInput, {
          ...(input.folder === undefined ? {} : { folder: input.folder }),
          ...(input.heard === undefined ? {} : { heard: input.heard }),
        });
        return updateMessage(deps, who.businessId, input.id, patch);
      }),
      delete: base.voicemailMessages.delete.handler(async ({ input, context }) => {
        const who = await paidActor(context.headers);
        await messageAccess(deps, who.businessId, input.id, who);
        await deleteMessage(deps, who.businessId, input.id);
        return { ok: true };
      }),
    },
  };
}
type Deposit = ReturnType<typeof internalVoicemailInput.parse>;
async function existing(db: Db, input: Deposit, sha: string) {
  const [row] = await db
    .select({
      ...getTableColumns(voicemailMessages),
      sameTime: sql<boolean>`${voicemailMessages.receivedAt} = ${input.receivedAt}::timestamptz`,
    })
    .from(voicemailMessages)
    .where(eq(voicemailMessages.producerMessageId, input.producerMessageId));
  if (!row) return null;
  if (
    row.businessId !== input.businessId ||
    row.mailboxId !== input.mailboxId ||
    row.caller !== input.caller ||
    row.sessionId !== (input.sessionId ?? null) ||
    !row.sameTime ||
    row.uploadSha256 !== sha
  )
    throw new ORPCError("CONFLICT", { message: "Producer voicemail identity conflicts" });
  return { id: row.id, created: false };
}
export function registerVoicemailRoutes(app: ReturnType<typeof createApp>, deps: Deps) {
  app.post("/internal/voicemail-messages", async (c) => {
    requireInternal(c.req.raw.headers);
    const input = parse(internalVoicemailInput, c.req.query());
    const box = await mailbox(deps.db, input.businessId, input.mailboxId);
    const bytes = new Uint8Array(await c.req.arrayBuffer()),
      sha = createHash("sha256").update(bytes).digest("hex");
    const prior = await existing(deps.db, input, sha);
    if (prior) return c.json({ id: prior.id }, 200);
    if (!box.enabled) throw new ORPCError("CONFLICT", { message: "Mailbox is disabled" });
    const result = await storeAsset(
      deps,
      { businessId: input.businessId, kind: "voicemail", name: null, bytes, createdByUserId: null },
      async (tx, assetId) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`voicemail:${input.producerMessageId}`}, 0))`,
        );
        const prior = await existing(tx, input, sha);
        if (prior) return prior;
        const [box] = await tx
          .select({ enabled: voicemailMailboxes.enabled })
          .from(voicemailMailboxes)
          .where(mailboxWhere(input.businessId, input.mailboxId))
          .for("share");
        if (!box) throw notFound();
        if (!box.enabled) throw new ORPCError("CONFLICT", { message: "Mailbox is disabled" });
        const [row] = await tx
          .insert(voicemailMessages)
          .values({
            businessId: input.businessId,
            mailboxId: input.mailboxId,
            assetId,
            producerMessageId: input.producerMessageId,
            uploadSha256: sha,
            caller: input.caller,
            sessionId: input.sessionId ?? null,
            receivedAt: input.receivedAt,
          })
          .returning({ id: voicemailMessages.id });
        return { id: row!.id, created: true };
      },
    );
    return c.json({ id: result.id }, result.created ? 201 : 200);
  });
  app.get("/internal/mailboxes/:id/messages", async (c) => {
    requireInternal(c.req.raw.headers);
    const input = parse(internalMailboxListInput, c.req.query()),
      id = parse(uuid, c.req.param("id"));
    await mailbox(deps.db, input.businessId, id);
    return c.json(
      await listMessages(
        deps,
        input.businessId,
        id,
        input.folder,
        input.cursor,
        input.limit,
        "asc",
      ),
    );
  });
  app.get("/internal/mailboxes/:id/greeting", async (c) => {
    requireInternal(c.req.raw.headers);
    const { businessId } = parse(internalBusinessInput, c.req.query()),
      id = parse(uuid, c.req.param("id"));
    const box = await mailbox(deps.db, businessId, id);
    if (!box.greetingAssetId) throw notFound();
    const [asset] = await deps.db
      .select({ id: audioAssets.id, objectKey: audioAssets.objectKey })
      .from(audioAssets)
      .where(readyGreeting(businessId, box.greetingAssetId));
    if (!asset) throw notFound();
    return assetResponse(deps.store, asset, c.req.raw.signal);
  });
  app.get("/api/v1/voicemail-messages/:id/content", async (c) => {
    const who = await paidActor(c.req.raw.headers),
      id = parse(uuid, c.req.param("id"));
    await messageAccess(deps, who.businessId, id, who);
    return content(deps, who.businessId, id, c.req.raw.signal);
  });
  app.get("/internal/voicemail-messages/:id/content", async (c) => {
    requireInternal(c.req.raw.headers);
    const { businessId } = parse(internalBusinessInput, c.req.query()),
      id = parse(uuid, c.req.param("id"));
    await messageAccess(deps, businessId, id);
    return content(deps, businessId, id, c.req.raw.signal);
  });
  app.patch("/internal/voicemail-messages/:id", async (c) => {
    requireInternal(c.req.raw.headers);
    const { businessId } = parse(internalBusinessInput, c.req.query()),
      id = parse(uuid, c.req.param("id"));
    await messageAccess(deps, businessId, id);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new ORPCError("BAD_REQUEST");
    }
    return c.json(await updateMessage(deps, businessId, id, parse(voicemailPatchInput, body)));
  });
  app.delete("/internal/voicemail-messages/:id", async (c) => {
    requireInternal(c.req.raw.headers);
    const { businessId } = parse(internalBusinessInput, c.req.query()),
      id = parse(uuid, c.req.param("id"));
    // Repeats succeed so phone-side retries are safe.
    await deleteMessage(deps, businessId, id);
    return c.json({ ok: true });
  });
}
