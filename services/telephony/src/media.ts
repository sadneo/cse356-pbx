// FreeSWITCH plays stored audio through Telephony. Its http:// file reader cannot send
// credentials except inside the URL, which FreeSWITCH logs, so each URL carries a signature that
// grants only that one file.
import { createHmac } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { equalSecrets, requiredEnv } from "@pbx/runtime/http";
import { logger } from "@pbx/runtime/log";
import type { MediaKind } from "./xml.ts";
import type { Folder, Mailbox } from "./voicemail.ts";

export const mediaKinds = ["asset", "mailbox", "message"] as const satisfies readonly MediaKind[];

const sign = (path: string) =>
  createHmac("sha256", requiredEnv("INTERNAL_TOKEN"))
    .update(`freeswitch-media:${path}`)
    .digest("base64url");

// Assets and voicemail messages never change under their id, so FreeSWITCH keeps them for a day
// instead of revalidating every 30 s (httapi.conf.xml), which waits on calls-media mid-call.
// Mailbox greetings change in place and keep the short global TTL.
const immutableKinds: ReadonlySet<MediaKind> = new Set(["asset", "message"]);
const immutableTtlSeconds = 86_400;

/** `origin` is Telephony's address as FreeSWITCH reached it. */
export function mediaUrl(origin: string, businessId: string, kind: MediaKind, id: string) {
  const path = `${businessId}/${kind}/${id}.wav`;
  const url = new URL(`/internal/freeswitch/media/${sign(path)}/${path}`, origin);
  // mod_httapi reads options from parentheses after the scheme; cache_control raises the TTL.
  const options = immutableKinds.has(kind) ? `(cache_control=${immutableTtlSeconds})` : "";
  return `${url.protocol}//${options}${url.host}${url.pathname}`;
}

export function verifyMedia(signature: string, businessId: string, kind: string, file: string) {
  if (!equalSecrets(signature, sign(`${businessId}/${kind}/${file}`)))
    throw new ORPCError("UNAUTHORIZED");
}

const contentPaths: Record<MediaKind, (id: string) => string> = {
  asset: (id) => `/internal/audio-assets/${id}/content`,
  mailbox: (id) => `/internal/mailboxes/${id}/greeting`,
  message: (id) => `/internal/voicemail-messages/${id}/content`,
};

export function callsMedia(path: string, businessId: string, init: RequestInit = {}) {
  const url = new URL(path, requiredEnv("CALLS_MEDIA_URL"));
  url.searchParams.set("businessId", businessId);
  return fetch(url, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(5_000),
    headers: {
      ...init.headers,
      authorization: `Bearer ${requiredEnv("INTERNAL_TOKEN")}`,
    },
  });
}

export const mediaContent = (businessId: string, kind: MediaKind, id: string) =>
  callsMedia(contentPaths[kind](id), businessId);

/** Missing greetings and unreachable storage both fall back to the stock prompt. */
export async function hasGreeting(businessId: string, mailboxId: string) {
  try {
    const response = await callsMedia(contentPaths.mailbox(mailboxId), businessId, {
      method: "HEAD",
      signal: AbortSignal.timeout(1_000),
    });
    return response.ok;
  } catch (error) {
    logger.warn({ err: error, mailboxId }, "Greeting check failed; using the stock prompt");
    return false;
  }
}

async function json<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error(`Calls/media answered ${response.status}`);
  return (await response.json()) as T;
}

export function mailbox(businessId: string, mailboxId: string): Mailbox {
  const list = async (folder: Folder, cursor: string | null, limit: number) => {
    const query = new URLSearchParams({ folder, limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    return json<{ items: { id: string }[]; nextCursor: string | null }>(
      await callsMedia(`/internal/mailboxes/${mailboxId}/messages?${query}`, businessId),
    );
  };
  const patch = async (id: string, method: "PATCH" | "DELETE", body?: unknown) => {
    await json(
      await callsMedia(`/internal/voicemail-messages/${id}`, businessId, {
        method,
        ...(body
          ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } }
          : {}),
      }),
    );
  };
  return {
    async first(folder, cursor) {
      const page = await list(folder, cursor, 1);
      const [message] = page.items;
      return message ? { id: message.id, next: page.nextCursor } : null;
    },
    // shortcut: counts at most one page (100); add a count to the internal route if boxes grow.
    count: async (folder) => (await list(folder, null, 100)).items.length,
    save: (id) => patch(id, "PATCH", { folder: "saved", heard: true }),
    remove: (id) => patch(id, "DELETE"),
  };
}
