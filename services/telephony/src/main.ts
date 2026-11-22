import { fileURLToPath } from "node:url";
import { and, asc, eq, gt, inArray, isNull, lt, ne, or, type SQL } from "drizzle-orm";
import { z } from "zod";
import { v5 as uuidv5 } from "uuid";
import type { CallLegEnded } from "@pbx/contracts";
import { implement, ORPCError } from "@orpc/server";
import { callAuthorizationSchema, e164, telephonyApi } from "@pbx/contracts/api";
import { database, type Database, type Transaction } from "@pbx/runtime/database";
import { paidActor } from "@pbx/runtime/auth";
import {
  createApp,
  listen,
  mountApi,
  requiredEnv,
  requireInternal,
  type RequestContext,
} from "@pbx/runtime/http";
import { broker, consume, event, startOutbox } from "@pbx/runtime/messaging";
import {
  billingAccounts,
  callerBlocklists,
  callFeatures,
  inbox,
  kamailioCdrs,
  numberRoutes,
  numbers,
  outbox,
  sipDirectory,
} from "./schema.ts";
import {
  type CallContext,
  type DialTarget,
  dialplanXml,
  deniedDialplanXml,
  directoryXml,
  divertReasons,
  notFound,
  spoolDir,
} from "./xml.ts";
import { hasGreeting, mailbox, mediaContent, mediaKinds, mediaUrl, verifyMedia } from "./media.ts";
import { voicemailStep } from "./voicemail.ts";
import { drainSpool, spoolUpload } from "./spool.ts";
import { kamailioLeg, parseFreeSwitchCdr, parseKamailioSpool } from "./cdr.ts";
import { authorizeExternalLeg, callerE164, routeOutbound } from "./policy.ts";
import { logger } from "@pbx/runtime/log";

// The SIP edge runs this beside FreeSWITCH; it needs no database.
if (process.argv.includes("--upload-spool")) {
  const upload = spoolUpload(
    requiredEnv("CALLS_MEDIA_URL"),
    requiredEnv("TELEPHONY_URL"),
    requiredEnv("INTERNAL_TOKEN"),
  );
  for (;;) {
    await drainSpool(spoolDir, upload).catch((error: unknown) =>
      logger.error({ err: error }, "Spool upload pass failed"),
    );
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
}
const { sql, db } = await database(
  "telephony",
  fileURLToPath(new URL("./drizzle", import.meta.url)),
);
// Run after migrations, using only the projection owner's database credential.
// Kamailio receives SELECT on its adapter view and owns its separate location schema.
if (process.argv.includes("--configure-kamailio")) {
  try {
    await sql.begin(async (tx) => {
      await tx`GRANT USAGE ON SCHEMA telephony TO pbx_kamailio`;
      await tx`GRANT SELECT ON telephony.kamailio_subscriber TO pbx_kamailio`;
      await tx`GRANT SELECT ON telephony.kamailio_dial TO pbx_kamailio`;
      await tx`GRANT INSERT ON telephony.kamailio_cdrs TO pbx_kamailio`;
    });
  } finally {
    await sql.end();
  }
  process.exit(0);
}
const { channel, connection } = await broker();
// Projections take full snapshots, not deltas: a newer revision can safely supersede an older one.
await consume(db, inbox, connection, "telephony.billing", async (tx, { businessId, ...b }) => {
  const fields = { ...b, pastDueAt: b.pastDueAt === null ? null : new Date(b.pastDueAt) };
  await tx
    .insert(billingAccounts)
    .values({ businessId, ...fields })
    .onConflictDoUpdate({
      target: billingAccounts.businessId,
      set: fields,
      setWhere: lt(billingAccounts.revision, b.revision),
    });
});
await consume(db, inbox, connection, "telephony.extensions", async (tx, { id, ...e }) => {
  const { businessId, ...fields } = e;
  await tx
    .insert(sipDirectory)
    .values({ id, ...e })
    .onConflictDoUpdate({
      target: sipDirectory.id,
      set: fields,
      setWhere: and(
        lt(sipDirectory.revision, e.revision),
        eq(sipDirectory.businessId, businessId),
      )!,
    });
});
await consume(db, inbox, connection, "telephony.call_features", async (tx, { id, ...f }) => {
  const { businessId, ...fields } = f;
  await tx
    .insert(callFeatures)
    .values({ id, ...f })
    .onConflictDoUpdate({
      target: callFeatures.id,
      set: fields,
      setWhere: and(
        lt(callFeatures.revision, f.revision),
        eq(callFeatures.businessId, businessId),
      )!,
    });
});
await consume(db, inbox, connection, "telephony.numbers", async (tx, n) => {
  const fields = {
    businessId: n.businessId,
    e164: n.number,
    status: n.status,
    releaseAt: n.releaseAt === null ? null : new Date(n.releaseAt),
    revision: n.revision,
  };
  await tx
    .insert(numbers)
    .values({ id: n.id, ...fields })
    .onConflictDoUpdate({
      target: numbers.id,
      set: fields,
      setWhere: lt(numbers.revision, n.revision),
    });
});
await consume(
  db,
  inbox,
  connection,
  "telephony.caller_blocklists",
  async (tx, { businessId, ...l }) => {
    await tx
      .insert(callerBlocklists)
      .values({ businessId, ...l })
      .onConflictDoUpdate({
        target: callerBlocklists.businessId,
        set: l,
        setWhere: lt(callerBlocklists.revision, l.revision),
      });
  },
);
// A resold number's route changes business; PBX checked ownership before publishing.
await consume(db, inbox, connection, "telephony.number_routes", async (tx, { id, ...r }) => {
  await tx
    .insert(numberRoutes)
    .values({ id, ...r })
    .onConflictDoUpdate({
      target: numberRoutes.id,
      set: r,
      setWhere: lt(numberRoutes.revision, r.revision),
    });
});
startOutbox(sql, "telephony", channel);

// A leg's event id derives from its source identity, so a CDR delivered twice (a FreeSWITCH retry,
// or Kamailio's database and spool) publishes once while its outbox row is kept, and consumers'
// inboxes and source-identity keys drop later copies.
const legNamespace = "a4a75e7d-4fb5-4929-b982-a0d36802624b";
async function storeLeg(tx: Database | Transaction, leg: CallLegEnded) {
  const stored = await tx
    .insert(outbox)
    .values({
      ...event("call.leg.ended", leg.sessionId, 1, leg),
      id: uuidv5(`${leg.source}:${leg.sourceLegId}`, legNamespace),
    })
    .onConflictDoNothing()
    .returning({ id: outbox.id });
  return stored.length > 0;
}

// Kamailio writes direct-call records to a table; turn them into the same events.
async function importKamailioCdrs() {
  await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(kamailioCdrs)
      .limit(100)
      .for("update", { skipLocked: true });
    for (const row of rows) {
      // A direct call's callee is an extension number of the same business.
      const direct = !row.vendor && !row.blocked;
      const [callee] = direct
        ? await tx
            .select({ id: sipDirectory.id })
            .from(sipDirectory)
            .where(
              and(
                eq(sipDirectory.businessId, row.businessId),
                eq(sipDirectory.number, row.callee),
                eq(sipDirectory.deleted, false),
              ),
            )
        : [];
      const leg = kamailioLeg(row, callee?.id ?? null);
      await storeLeg(tx, leg);
      await tx.delete(kamailioCdrs).where(eq(kamailioCdrs.id, row.id));
    }
  });
}
let importing = false;
setInterval(() => {
  if (importing) return;
  importing = true;
  importKamailioCdrs()
    .catch((error: unknown) => logger.error({ err: error }, "Kamailio call record import failed"))
    .finally(() => {
      importing = false;
    });
}, 1_000).unref();

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// FreeSWITCH's dialplan request fields Telephony reads. Missing or malformed optional fields fall
// back to their neutral value.
const text = z.string().catch("");
const count = z.coerce.number().int().min(0).catch(0);
const dialplanRequest = z.object({
  "Caller-Context": text,
  "Caller-Destination-Number": text,
  "Caller-Caller-ID-Number": text,
  "variable_sip_h_X-PBX-Business": text,
  "variable_sip_h_X-PBX-Reason": text,
  "variable_sip_h_X-PBX-Caller": text,
  "variable_sip_h_X-PBX-Extension": text,
  variable_pbx_divert: text,
  variable_pbx_forwarded: z.literal("true").optional().catch(undefined),
  variable_pbx_digit: z
    .string()
    .regex(/^[0-9*#]$/)
    .catch(""),
  variable_pbx_ivr_tries: count,
  variable_pbx_hops: count,
});

// Numbers a business owns and that still receive calls, including those awaiting release.
const liveNumber = () =>
  and(
    ne(numbers.status, "released"),
    or(isNull(numbers.releaseAt), gt(numbers.releaseAt, new Date())),
  );

// The business's current owner of an incoming call's number and that number's route. A route
// left behind by a previous owner of a resold number does not match the business.
async function numberRoute(number: string) {
  const [row] = await db
    .select({ businessId: numbers.businessId, destination: numberRoutes.destination })
    .from(numbers)
    .innerJoin(
      numberRoutes,
      and(eq(numberRoutes.id, numbers.id), eq(numberRoutes.businessId, numbers.businessId)),
    )
    .where(and(eq(numbers.e164, number), liveNumber()));
  return row?.destination ? { businessId: row.businessId, destination: row.destination } : null;
}

// Kamailio sets the X-PBX-* headers on calls it hands over and strips client-supplied ones;
// FreeSWITCH accepts unauthenticated calls only from Kamailio (the `kamailio` ACL). Calls from the
// DID provider carry no business; their E.164 destination identifies it.
async function dialplan(input: Record<string, unknown>, origin: string): Promise<string> {
  const request = dialplanRequest.parse(input);
  const context = request["Caller-Context"];
  const isPublic = context === "public";
  const destination = request["Caller-Destination-Number"];
  const incoming =
    isPublic && !request["variable_sip_h_X-PBX-Business"] && e164.safeParse(destination).success;
  const route = incoming ? await numberRoute(destination) : null;
  if (incoming && !route) return notFound;
  const businessId =
    route?.businessId ??
    (isPublic ? request["variable_sip_h_X-PBX-Business"] : context.slice("business_".length));
  if (!uuidPattern.test(businessId) || (!isPublic && context !== `business_${businessId}`))
    return notFound;
  // Public calls carry Kamailio's reason; FreeSWITCH's own failed bridges set pbx_divert.
  const divert = request.variable_pbx_divert;
  const reason = isPublic
    ? request["variable_sip_h_X-PBX-Reason"]
    : divert && (divert === "USER_BUSY" ? "busy" : "noanswer");
  if (reason && !(divertReasons as readonly string[]).includes(reason)) return notFound;
  const match = incoming
    ? null
    : /^(?:(\d{1,8})|(\*98)|vm_(\d{1,8})|(feature|ivr)_([0-9a-f-]{36})(?:_result)?|(\+?\d{9,20}))$/.exec(
        destination,
      );
  if (
    (!match && !incoming) ||
    // Publicly, Kamailio hands over extension numbers, *98, and external numbers its extensions dial.
    (match && isPublic && !match[1] && !match[2] && !match[6]) ||
    (isPublic &&
      match?.[6] &&
      (reason || !uuidPattern.test(request["variable_sip_h_X-PBX-Extension"]))) ||
    (!isPublic && match?.[2]) ||
    (match?.[5] && !uuidPattern.test(match[5])) ||
    (match?.[4] === "feature" && destination.endsWith("_result"))
  )
    return notFound;
  const extensionBy = async (condition: SQL | undefined) =>
    (
      await db
        .select()
        .from(sipDirectory)
        .where(
          and(eq(sipDirectory.businessId, businessId), eq(sipDirectory.enabled, true), condition),
        )
    )[0];
  // Kamailio identifies the authenticated extension on every feature call.
  const calling =
    isPublic && uuidPattern.test(request["variable_sip_h_X-PBX-Extension"])
      ? await extensionBy(eq(sipDirectory.id, request["variable_sip_h_X-PBX-Extension"]))
      : undefined;
  if (isPublic && match?.[6] && !calling) return notFound;
  const [account] = await db
    .select()
    .from(billingAccounts)
    .where(eq(billingAccounts.businessId, businessId));
  const caller = callerE164(request["Caller-Caller-ID-Number"]);
  const [blocklist] =
    incoming && caller
      ? await db.select().from(callerBlocklists).where(eq(callerBlocklists.businessId, businessId))
      : [];
  const call: CallContext = {
    businessId,
    context,
    did: incoming ? destination : null,
    destination,
    reason: (reason || null) as CallContext["reason"],
    forwarded: request.variable_pbx_forwarded === "true",
    digit: request.variable_pbx_digit,
    tries: request.variable_pbx_ivr_tries,
    hops: request.variable_pbx_hops,
    recording: account?.recording ?? false,
    // Until Billing republishes an older account, its schedules use UTC.
    timezone: account?.timezone ?? "UTC",
    caller: encodeURIComponent(
      (calling?.number ?? request["Caller-Caller-ID-Number"]).slice(0, 16),
    ),
    extension: calling ? { id: calling.id, number: calling.number } : null,
    now: new Date(),
    media: (kind, id) => mediaUrl(origin, businessId, kind, id),
  };
  const [number, voicemailCheck, mailboxNumber, prefix, featureId, external] =
    match?.slice(1) ?? [];
  let target: DialTarget | undefined;
  if (caller && blocklist?.numbers.includes(caller)) {
    target = { blocked: true };
  } else if (route) {
    target = { routed: route.destination };
  } else if (external) {
    target = { external };
  } else if (voicemailCheck) {
    const owner = await extensionBy(
      eq(sipDirectory.sipUsername, request["variable_sip_h_X-PBX-Caller"]),
    );
    if (owner)
      target = {
        voicemail: { mailboxId: owner.id, httapiUrl: `${origin}/internal/freeswitch/voicemail` },
      };
  } else if (mailboxNumber) {
    const owner = await extensionBy(eq(sipDirectory.number, mailboxNumber));
    if (owner)
      target = {
        mailbox: {
          id: owner.id,
          number: owner.number,
          greeting: await hasGreeting(businessId, owner.id),
        },
      };
  } else if (number) {
    const extension = await extensionBy(eq(sipDirectory.number, number));
    if (extension) target = { extension };
  } else if (featureId) {
    const [feature] = await db
      .select()
      .from(callFeatures)
      .where(
        and(
          eq(callFeatures.businessId, businessId),
          eq(callFeatures.deleted, false),
          eq(callFeatures.id, featureId),
        ),
      );
    if (feature?.config.kind === "ring_group" && prefix === "feature") {
      const members = feature.config.members.map((member) => member.number);
      const rows = members.length
        ? await db
            .select({ id: sipDirectory.id, number: sipDirectory.number })
            .from(sipDirectory)
            .where(
              and(
                eq(sipDirectory.businessId, businessId),
                eq(sipDirectory.enabled, true),
                inArray(sipDirectory.number, members),
              ),
            )
        : [];
      target = { feature, extensionIds: Object.fromEntries(rows.map((r) => [r.number, r.id])) };
    } else if (feature && (prefix !== "ivr" || feature.config.kind === "ivr_menu"))
      target = { feature };
  }
  return dialplanXml(call, target);
}

// An unauthenticated call reaches a business context only by a transfer from an earlier Telephony
// step, which set pbx_business_id. Otherwise the authenticated SIP identity must match.
async function deniedBusinessCall(input: Record<string, unknown>): Promise<string | undefined> {
  const context = typeof input["Caller-Context"] === "string" ? input["Caller-Context"] : "public";
  if (!context.startsWith("business_")) return undefined;
  const username = input["variable_sip_auth_username"];
  if (
    username === undefined &&
    input["variable_pbx_business_id"] === context.slice("business_".length)
  )
    return undefined;
  const [extension] =
    typeof username === "string"
      ? await db
          .select()
          .from(sipDirectory)
          .where(and(eq(sipDirectory.sipUsername, username), eq(sipDirectory.enabled, true)))
      : [];
  if (!extension || context !== `business_${extension.businessId}`)
    return deniedDialplanXml(context);
  const [policy] = await db
    .select()
    .from(billingAccounts)
    .where(eq(billingAccounts.businessId, extension.businessId));
  return authorizeExternalLeg({ external: true }, policy).allowed
    ? undefined
    : deniedDialplanXml(context);
}

const base = implement(telephonyApi).$context<RequestContext>();
const router = base.router({
  runtime: {
    extension: base.runtime.extension.handler(async ({ input, context }) => {
      const who = await paidActor(context.headers);
      const [extension] = await db
        .select({
          id: sipDirectory.id,
          revision: sipDirectory.revision,
          enabled: sipDirectory.enabled,
        })
        .from(sipDirectory)
        .where(and(eq(sipDirectory.id, input.id), eq(sipDirectory.businessId, who.businessId)));
      if (!extension)
        throw new ORPCError("NOT_FOUND", { message: "Extension has not reached the runtime" });
      return extension;
    }),
  },
});

const app = createApp(sql);
mountApi(app, router);
app.post("/internal/calls/authorize", async (c) => {
  requireInternal(c.req.raw.headers);
  const parsed = callAuthorizationSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success)
    throw new ORPCError("BAD_REQUEST", { message: "Invalid call authorization request" });
  const [policy] = await db
    .select()
    .from(billingAccounts)
    .where(eq(billingAccounts.businessId, parsed.data.businessId));
  return c.json(authorizeExternalLeg(parsed.data, policy));
});
// Kamailio asks before every PSTN leg (route[PSTN] in kamailio.cfg). A 200 reply is
// "<vendor>;<e164>;<caller id>"; a 403 reply is "<reason>;<e164, or empty if not a number>".
const outboundRequest = z.object({
  businessId: z.uuid(),
  dialed: z.string().regex(/^\+?\d{1,20}$/),
});
app.post("/internal/calls/outbound", async (c) => {
  requireInternal(c.req.raw.headers);
  const parsed = outboundRequest.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success)
    throw new ORPCError("BAD_REQUEST", { message: "Invalid outbound route request" });
  const { businessId, dialed } = parsed.data;
  const [policy] = await db
    .select()
    .from(billingAccounts)
    .where(eq(billingAccounts.businessId, businessId));
  // shortcut: the lowest live number is every call's caller ID; add a per-extension choice if wanted.
  const [callerId] = await db
    .select({ e164: numbers.e164 })
    .from(numbers)
    .where(and(eq(numbers.businessId, businessId), liveNumber()))
    .orderBy(asc(numbers.e164))
    .limit(1);
  const route = routeOutbound(dialed, policy, callerId?.e164);
  return route.allowed
    ? c.text(`${route.vendor};${route.e164};${route.callerId}`)
    : c.text(`${route.reason};${route.e164 ?? ""}`, 403);
});
app.post("/internal/freeswitch/xml", async (c) => {
  requireInternal(c.req.raw.headers);
  const input = await c.req.parseBody();
  let xml = notFound;
  if (
    input.section === "directory" &&
    input.domain === requiredEnv("SIP_REALM") &&
    typeof input.user === "string"
  ) {
    const [extension] = await db
      .select()
      .from(sipDirectory)
      .where(and(eq(sipDirectory.sipUsername, input.user), eq(sipDirectory.enabled, true)));
    if (extension) xml = directoryXml(extension, requiredEnv("SIP_REALM"));
  } else if (input.section === "dialplan") {
    xml = (await deniedBusinessCall(input)) ?? (await dialplan(input, new URL(c.req.url).origin));
  }
  // Unknown routes fail closed: FreeSWITCH falls back to the static public context, which rejects.
  return c.body(xml, 200, { "content-type": "application/xml" });
});
app.get("/internal/freeswitch/media/:signature/:businessId/:kind/:file", async (c) => {
  const { signature, businessId, kind, file } = c.req.param();
  verifyMedia(signature, businessId, kind, file);
  const id = file.replace(/\.wav$/, "");
  const known = mediaKinds.find((candidate) => candidate === kind);
  if (!known || !uuidPattern.test(businessId) || !uuidPattern.test(id)) return c.notFound();
  const upstream = await mediaContent(businessId, known, id);
  return new Response(upstream.body, {
    status: upstream.status,
    headers: { "content-type": upstream.headers.get("content-type") ?? "audio/wav" },
  });
});
// mod_httapi posts each step of the *98 conversation (see voicemail.ts).
app.post("/internal/freeswitch/voicemail", async (c) => {
  requireInternal(c.req.raw.headers);
  const form = await c.req.parseBody();
  const params = Object.fromEntries(
    Object.entries(form).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  const businessId = params.pbx_business_id ?? "";
  const mailboxId = params.pbx_mailbox_id ?? "";
  if (!uuidPattern.test(businessId) || !uuidPattern.test(mailboxId))
    throw new ORPCError("BAD_REQUEST", { message: "Missing mailbox" });
  const origin = new URL(c.req.url).origin;
  const xml = await voicemailStep(params, mailbox(businessId, mailboxId), (id) =>
    mediaUrl(origin, businessId, "message", id),
  );
  return c.body(xml, 200, { "content-type": "text/xml" });
});
// Spooled records Kamailio could not insert itself; importKamailioCdrs takes it from there.
app.post("/internal/kamailio/cdr", async (c) => {
  requireInternal(c.req.raw.headers);
  const rows = parseKamailioSpool(await c.req.text());
  if (rows.length) await db.insert(kamailioCdrs).values(rows).onConflictDoNothing();
  return c.json({ received: rows.length }, 202);
});
app.post("/internal/freeswitch/cdr", async (c) => {
  requireInternal(c.req.raw.headers);
  let input: Record<string, unknown>;
  try {
    input = c.req.header("content-type")?.startsWith("application/json")
      ? await c.req.json()
      : await c.req.parseBody();
    if (typeof input.cdr === "string") input = JSON.parse(input.cdr);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error();
  } catch {
    throw new ORPCError("BAD_REQUEST", { message: "Invalid CDR document" });
  }
  const variables = input.variables as Record<string, unknown> | undefined;
  // shortcut: the leg FreeSWITCH places to finish an attended transfer to a party it was not
  // bridged to has no accounting variables, so it is not recorded; the transferred caller's own
  // leg still covers the call. Carry the business onto that leg to record it too.
  if (variables && !variables.pbx_business_id && variables["sip_h_X-FS-Refer-For"])
    return c.json({ stored: false }, 202);
  const parsed = parseFreeSwitchCdr(input);
  return c.json({ stored: await storeLeg(db, parsed) }, 202);
});
listen(app);
