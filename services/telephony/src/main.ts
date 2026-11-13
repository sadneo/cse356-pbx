import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import { implement, ORPCError } from "@orpc/server";
import { callAuthorizationSchema, telephonyApi } from "@pbx/contracts/api";
import { database } from "@pbx/runtime/database";
import { paidActor } from "@pbx/runtime/auth";
import {
  createApp,
  listen,
  mountApi,
  equalSecrets,
  requiredEnv,
  requireInternal,
  type RequestContext,
} from "@pbx/runtime/http";
import { broker, consume, event, startOutbox } from "@pbx/runtime/messaging";
import { billingAccounts, callFeatures, cdrReceipts, outbox, sipDirectory } from "./schema.ts";
import {
  type CallContext,
  type DialTarget,
  dialplanXml,
  directoryXml,
  divertReasons,
  notFound,
} from "./xml.ts";
import { parseFreeSwitchCdr } from "./cdr.ts";
import { authorizeExternalLeg } from "./policy.ts";
import { deniedDialplanXml } from "./xml.ts";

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
    });
  } finally {
    await sql.end();
  }
  process.exit(0);
}
const { channel, connection } = await broker();
await consume(sql, "telephony", connection, "telephony.billing", async (tx, message) => {
  if (message.type !== "billing.account.updated") return;
  const b = message.payload;
  await tx`INSERT INTO telephony.billing_accounts (business_id, status, past_due_at, revision)
    VALUES (${b.businessId}, ${b.status}, ${b.pastDueAt}, ${b.revision})
    ON CONFLICT (business_id) DO UPDATE SET status = EXCLUDED.status, past_due_at = EXCLUDED.past_due_at, revision = EXCLUDED.revision
    WHERE telephony.billing_accounts.revision < EXCLUDED.revision`;
});
await consume(sql, "telephony", connection, "telephony.extensions", async (tx, message) => {
  if (message.type !== "extension.upserted") return;
  const e = message.payload;
  // Full snapshots, not deltas: a newer revision can safely supersede an older one.
  await tx`INSERT INTO telephony.sip_directory (id, business_id, assigned_user_id, number, display_name, sip_username, sip_ha1, enabled,
      forward_always, forward_busy, forward_no_answer, revision)
    VALUES (${e.id}, ${e.businessId}, ${e.assignedUserId}, ${e.number}, ${e.displayName}, ${e.sipUsername}, ${e.sipHa1}, ${e.enabled},
      ${e.forwardAlways}, ${e.forwardBusy}, ${e.forwardNoAnswer}, ${e.revision})
    ON CONFLICT (id) DO UPDATE SET assigned_user_id = EXCLUDED.assigned_user_id, number = EXCLUDED.number,
      display_name = EXCLUDED.display_name, sip_username = EXCLUDED.sip_username, sip_ha1 = EXCLUDED.sip_ha1,
      enabled = EXCLUDED.enabled, forward_always = EXCLUDED.forward_always, forward_busy = EXCLUDED.forward_busy,
      forward_no_answer = EXCLUDED.forward_no_answer, revision = EXCLUDED.revision
    WHERE telephony.sip_directory.revision < EXCLUDED.revision AND telephony.sip_directory.business_id = EXCLUDED.business_id`;
});
await consume(sql, "telephony", connection, "telephony.call_features", async (tx, message) => {
  if (message.type !== "call_feature.upserted") return;
  const f = message.payload;
  // A tombstone releases its number for reuse.
  const number = f.deleted ? null : f.number;
  await tx`INSERT INTO telephony.call_features (id, business_id, number, name, config, revision, deleted)
    VALUES (${f.id}, ${f.businessId}, ${number}, ${f.name}, ${JSON.stringify(f.config)}::jsonb, ${f.revision}, ${f.deleted})
    ON CONFLICT (id) DO UPDATE SET number = EXCLUDED.number, name = EXCLUDED.name, config = EXCLUDED.config,
      revision = EXCLUDED.revision, deleted = EXCLUDED.deleted
    WHERE telephony.call_features.revision < EXCLUDED.revision AND telephony.call_features.business_id = EXCLUDED.business_id`;
});
startOutbox(sql, "telephony", channel);

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Kamailio sets the X-PBX-* headers on calls it hands over and strips client-supplied ones;
// FreeSWITCH accepts unauthenticated calls only from Kamailio's loopback address.
async function dialplan(input: Record<string, unknown>): Promise<string> {
  const value = (key: string) => (typeof input[key] === "string" ? input[key] : "");
  const context = value("Caller-Context");
  const isPublic = context === "public";
  const businessId = isPublic
    ? value("variable_sip_h_X-PBX-Business")
    : context.slice("business_".length);
  if (!uuidPattern.test(businessId) || (!isPublic && context !== `business_${businessId}`))
    return notFound;
  const reason = isPublic ? value("variable_sip_h_X-PBX-Reason") : "";
  if (reason && !(divertReasons as readonly string[]).includes(reason)) return notFound;
  const destination = value("Caller-Destination-Number");
  const match = /^(?:(\d{1,8})|(feature|ivr)_([0-9a-f-]{36})(?:_result)?)$/.exec(destination);
  if (
    !match ||
    (isPublic && !match[1]) ||
    (match[3] && !uuidPattern.test(match[3])) ||
    (match[2] === "feature" && destination.endsWith("_result"))
  )
    return notFound;
  const count = (key: string) => Math.max(0, Number.parseInt(value(key), 10) || 0);
  const call: CallContext = {
    businessId,
    context,
    destination,
    reason: (reason || null) as CallContext["reason"],
    forwarded: value("variable_pbx_forwarded") === "true",
    digit: /^[0-9*#]$/.test(value("variable_pbx_digit")) ? value("variable_pbx_digit") : "",
    tries: count("variable_pbx_ivr_tries"),
    hops: count("variable_pbx_hops"),
  };
  let target: DialTarget | undefined;
  const [number, prefix, featureId] = [match[1], match[2], match[3]];
  if (number) {
    const [extension] = await db
      .select()
      .from(sipDirectory)
      .where(
        and(
          eq(sipDirectory.businessId, businessId),
          eq(sipDirectory.number, number),
          eq(sipDirectory.enabled, true),
        ),
      );
    if (extension) target = { extension };
  }
  if (!target && !call.reason) {
    const [feature] = await db
      .select()
      .from(callFeatures)
      .where(
        and(
          eq(callFeatures.businessId, businessId),
          eq(callFeatures.deleted, false),
          number ? eq(callFeatures.number, number) : eq(callFeatures.id, featureId!),
        ),
      );
    if (feature && (prefix !== "ivr" || feature.config.kind === "ivr_menu")) target = { feature };
  }
  return dialplanXml(call, target);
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
  return c.json(authorizeExternalLeg(parsed.data.external, policy));
});
app.post("/internal/freeswitch/xml", async (c) => {
  const credentials = Buffer.from(`freeswitch:${requiredEnv("INTERNAL_TOKEN")}`).toString("base64");
  if (!equalSecrets(c.req.header("authorization") ?? "", `Basic ${credentials}`)) {
    requireInternal(c.req.raw.headers);
  }
  const input = await c.req.parseBody();
  let xml = notFound;
  if (input.section === "dialplan") {
    // The authenticated SIP identity is authoritative; tenant variables supplied by a phone are not.
    const username = input["variable_sip_auth_username"];
    const [extension] =
      typeof username === "string"
        ? await db
            .select()
            .from(sipDirectory)
            .where(and(eq(sipDirectory.sipUsername, username), eq(sipDirectory.enabled, true)))
        : [];
    const context =
      typeof input["Caller-Context"] === "string" ? input["Caller-Context"] : "public";
    // Kamailio handoffs and our own transfers arrive unauthenticated on loopback; dialplan() checks those.
    if (
      typeof username === "string" &&
      username !== "" &&
      context.startsWith("business_") &&
      (!extension || context !== `business_${extension.businessId}`)
    )
      xml = deniedDialplanXml(context);
    else if (extension && context === `business_${extension.businessId}`) {
      const [policy] = await db
        .select()
        .from(billingAccounts)
        .where(eq(billingAccounts.businessId, extension.businessId));
      if (!authorizeExternalLeg(true, policy).allowed) xml = deniedDialplanXml(context);
    }
  }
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
  } else if (input.section === "dialplan" && xml === notFound) {
    xml = await dialplan(input);
  }
  // Unknown routes fail closed: FreeSWITCH falls back to the static public context, which rejects.
  return c.body(xml, 200, { "content-type": "application/xml" });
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
  const parsed = parseFreeSwitchCdr(input);
  const stored = await db.transaction(async (tx) => {
    const [receipt] = await tx
      .insert(cdrReceipts)
      .values({ source: parsed.source, sourceLegId: parsed.sourceLegId, payload: parsed })
      .onConflictDoNothing()
      .returning();
    if (!receipt) return false;
    await tx.insert(outbox).values(event("call.leg.ended", parsed.sessionId, 1, parsed));
    return true;
  });
  return c.json({ stored }, 202);
});
listen(app);
