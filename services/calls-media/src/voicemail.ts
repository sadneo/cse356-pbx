import { createHash } from "node:crypto";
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
import type { Sql, Transaction } from "@pbx/runtime/database";
import { requireInternal, type createApp, type RequestContext } from "@pbx/runtime/http";
import { assetResponse, mediaCursor, nextCursor, storeAsset, type Deps } from "./assets.ts";

type Mailbox = {
  id: string;
  business_id: string;
  assigned_user_id: string | null;
  enabled: boolean;
  greeting_asset_id: string | null;
};
type Message = {
  id: string;
  caller: string;
  session_id: string | null;
  received_at: string;
  folder: "new" | "saved" | "deleted";
  heard_at: string | null;
  duration_ms: number;
};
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
const item = (r: Message) => ({
  id: r.id,
  caller: r.caller,
  sessionId: r.session_id,
  receivedAt: new Date(r.received_at).toISOString(),
  folder: r.folder,
  heard: r.heard_at !== null,
  durationMs: r.duration_ms,
});
export async function upsertMailbox(tx: Transaction, c: ExtensionSnapshot) {
  await tx`INSERT INTO calls_media.voicemail_mailboxes (id, business_id, extension_number, display_name, assigned_user_id, enabled, revision)
    VALUES (${c.id}, ${c.businessId}, ${c.number}, ${c.displayName}, ${c.assignedUserId}, ${c.enabled}, ${c.revision})
    ON CONFLICT (id) DO UPDATE SET extension_number = EXCLUDED.extension_number, display_name = EXCLUDED.display_name, assigned_user_id = EXCLUDED.assigned_user_id, enabled = EXCLUDED.enabled, revision = EXCLUDED.revision
    WHERE calls_media.voicemail_mailboxes.revision < EXCLUDED.revision AND calls_media.voicemail_mailboxes.business_id = EXCLUDED.business_id`;
}
async function mailbox(sql: Sql | Transaction, business: string, id: string, who?: Actor) {
  const [row] = await sql<
    Mailbox[]
  >`SELECT * FROM calls_media.voicemail_mailboxes WHERE id = ${id} AND business_id = ${business}`;
  if (!row || (who && who.role !== "admin" && row.assigned_user_id !== who.userId))
    throw notFound();
  return row;
}
async function messageAccess(deps: Deps, business: string, id: string, who?: Actor) {
  const [row] =
    await deps.sql`SELECT mailbox_id FROM calls_media.voicemail_messages WHERE id = ${id} AND business_id = ${business}`;
  if (!row) throw notFound();
  await mailbox(deps.sql, business, row.mailbox_id, who);
}
export async function listMessages(
  deps: Deps,
  business: string,
  mailboxId: string,
  folder: Message["folder"],
  cursorValue: string | undefined,
  limit: number,
  order: "asc" | "desc",
) {
  const sql = deps.sql,
    cursor = mediaCursor(cursorValue);
  const rows = await sql<
    Message[]
  >`SELECT m.*, a.duration_ms FROM calls_media.voicemail_messages m JOIN calls_media.audio_assets a ON a.id = m.asset_id
    WHERE m.business_id = ${business} AND m.mailbox_id = ${mailboxId} AND m.folder = ${folder} AND a.status = 'ready'
    ${cursor ? (order === "asc" ? sql`AND (m.received_at, m.id) > (${cursor[0]}::timestamptz, ${cursor[1]}::uuid)` : sql`AND (m.received_at, m.id) < (${cursor[0]}::timestamptz, ${cursor[1]}::uuid)`) : sql``}
    ORDER BY ${order === "asc" ? sql`m.received_at ASC, m.id ASC` : sql`m.received_at DESC, m.id DESC`} LIMIT ${limit + 1}`;
  return {
    items: rows.slice(0, limit).map(item),
    nextCursor: nextCursor(rows, limit, rows[Math.min(rows.length, limit) - 1]?.received_at ?? ""),
  };
}
export async function updateMessage(deps: Deps, business: string, id: string, patch: Patch) {
  const sql = deps.sql;
  return sql.begin(async (tx) => {
    const [updated] =
      await tx`UPDATE calls_media.voicemail_messages SET folder = ${patch.folder ?? tx`folder`},
      heard_at = ${patch.heard === undefined ? tx`heard_at` : patch.heard ? tx`coalesce(heard_at, now())` : null},
      deleted_at = ${patch.folder === undefined ? tx`deleted_at` : patch.folder === "deleted" ? tx`coalesce(deleted_at, now())` : null}
      WHERE id = ${id} AND business_id = ${business} RETURNING asset_id`;
    if (!updated) throw notFound();
    const [row] = await tx<
      Message[]
    >`SELECT m.*, a.duration_ms FROM calls_media.voicemail_messages m JOIN calls_media.audio_assets a ON a.id = m.asset_id WHERE m.id = ${id} AND m.business_id = ${business}`;
    return item(row!);
  });
}
async function content(deps: Deps, business: string, id: string, signal: AbortSignal) {
  const [row] =
    await deps.sql`SELECT a.id, a.object_key FROM calls_media.voicemail_messages m JOIN calls_media.audio_assets a ON a.id = m.asset_id WHERE m.id = ${id} AND m.business_id = ${business} AND m.folder <> 'deleted' AND m.deleted_at IS NULL AND a.status = 'ready'`;
  if (!row) throw notFound();
  return assetResponse(deps.store, { id: row.id, objectKey: row.object_key }, signal);
}
export function voicemailHandlers(deps: Deps) {
  const base = implement(callsApi).$context<RequestContext>();
  return {
    mailboxes: {
      list: base.mailboxes.list.handler(async ({ context }) => {
        const who = await paidActor(context.headers),
          sql = deps.sql;
        const rows =
          await sql`SELECT b.*, (SELECT count(*)::int FROM calls_media.voicemail_messages m WHERE m.mailbox_id = b.id AND m.folder = 'new') AS new_count, (SELECT count(*)::int FROM calls_media.voicemail_messages m WHERE m.mailbox_id = b.id AND m.folder = 'saved') AS saved_count
          FROM calls_media.voicemail_mailboxes b WHERE business_id = ${who.businessId} ${who.role === "admin" ? sql`` : sql`AND assigned_user_id = ${who.userId}`} ORDER BY extension_number, id`;
        return rows.map((r) => ({
          id: r.id as string,
          extensionNumber: r.extension_number as string,
          displayName: r.display_name as string,
          greetingAssetId: r.greeting_asset_id as string | null,
          newCount: r.new_count as number,
          savedCount: r.saved_count as number,
        }));
      }),
      update: base.mailboxes.update.handler(async ({ input, context }) => {
        const who = await paidActor(context.headers);
        await deps.sql.begin(async (tx) => {
          if (input.greetingAssetId) {
            const [asset] =
              await tx`SELECT id FROM calls_media.audio_assets WHERE id = ${input.greetingAssetId} AND business_id = ${who.businessId} AND kind = 'greeting' AND status = 'ready' FOR UPDATE`;
            if (!asset) {
              await mailbox(tx, who.businessId, input.id, who);
              throw new ORPCError("BAD_REQUEST", {
                message: "Greeting must be a ready business greeting",
              });
            }
          }
          const [box] = await tx<
            Mailbox[]
          >`SELECT * FROM calls_media.voicemail_mailboxes WHERE id = ${input.id} AND business_id = ${who.businessId} FOR UPDATE`;
          if (!box || (who.role !== "admin" && box.assigned_user_id !== who.userId))
            throw notFound();
          await tx`UPDATE calls_media.voicemail_mailboxes SET greeting_asset_id = ${input.greetingAssetId} WHERE id = ${input.id} AND business_id = ${who.businessId}`;
        });
        return { ok: true };
      }),
      messages: base.mailboxes.messages.handler(async ({ input, context }) => {
        const who = await paidActor(context.headers);
        await mailbox(deps.sql, who.businessId, input.id, who);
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
        await updateMessage(deps, who.businessId, input.id, { folder: "deleted" });
        return { ok: true };
      }),
    },
  };
}
type Deposit = ReturnType<typeof internalVoicemailInput.parse>;
async function existing(sql: Sql | Transaction, input: Deposit, sha: string) {
  const [row] =
    await sql`SELECT *, received_at = ${input.receivedAt}::timestamptz AS same_time FROM calls_media.voicemail_messages WHERE producer_message_id = ${input.producerMessageId}`;
  if (!row) return null;
  if (
    row.business_id !== input.businessId ||
    row.mailbox_id !== input.mailboxId ||
    row.caller !== input.caller ||
    row.session_id !== (input.sessionId ?? null) ||
    !row.same_time ||
    row.upload_sha256 !== sha
  )
    throw new ORPCError("CONFLICT", { message: "Producer voicemail identity conflicts" });
  return { id: row.id as string, created: false };
}
export function registerVoicemailRoutes(app: ReturnType<typeof createApp>, deps: Deps) {
  app.post("/internal/voicemail-messages", async (c) => {
    requireInternal(c.req.raw.headers);
    const input = parse(internalVoicemailInput, c.req.query());
    const box = await mailbox(deps.sql, input.businessId, input.mailboxId);
    const bytes = new Uint8Array(await c.req.arrayBuffer()),
      sha = createHash("sha256").update(bytes).digest("hex");
    const prior = await existing(deps.sql, input, sha);
    if (prior) return c.json({ id: prior.id }, 200);
    if (!box.enabled) throw new ORPCError("CONFLICT", { message: "Mailbox is disabled" });
    const result = await storeAsset(
      deps,
      { businessId: input.businessId, kind: "voicemail", name: null, bytes, createdByUserId: null },
      async (tx, assetId) => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`voicemail:${input.producerMessageId}`}, 0))`;
        const prior = await existing(tx, input, sha);
        if (prior) return prior;
        const [box] =
          await tx`SELECT enabled FROM calls_media.voicemail_mailboxes WHERE id = ${input.mailboxId} AND business_id = ${input.businessId} FOR SHARE`;
        if (!box) throw notFound();
        if (!box.enabled) throw new ORPCError("CONFLICT", { message: "Mailbox is disabled" });
        const [row] =
          await tx`INSERT INTO calls_media.voicemail_messages (business_id, mailbox_id, asset_id, producer_message_id, upload_sha256, caller, session_id, received_at)
        VALUES (${input.businessId}, ${input.mailboxId}, ${assetId}, ${input.producerMessageId}, ${sha}, ${input.caller}, ${input.sessionId ?? null}, ${input.receivedAt}) RETURNING id`;
        return { id: row!.id as string, created: true };
      },
    );
    return c.json({ id: result.id }, result.created ? 201 : 200);
  });
  app.get("/internal/mailboxes/:id/messages", async (c) => {
    requireInternal(c.req.raw.headers);
    const input = parse(internalMailboxListInput, c.req.query()),
      id = parse(uuid, c.req.param("id"));
    await mailbox(deps.sql, input.businessId, id);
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
    const box = await mailbox(deps.sql, businessId, id);
    const [asset] =
      await deps.sql`SELECT id, object_key FROM calls_media.audio_assets WHERE id = ${box.greeting_asset_id} AND business_id = ${businessId} AND kind = 'greeting' AND status = 'ready'`;
    if (!asset) throw notFound();
    return assetResponse(
      deps.store,
      { id: asset.id, objectKey: asset.object_key },
      c.req.raw.signal,
    );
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
    await messageAccess(deps, businessId, id);
    await updateMessage(deps, businessId, id, { folder: "deleted" });
    return c.json({ ok: true });
  });
}
