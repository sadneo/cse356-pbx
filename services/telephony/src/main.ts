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
import { billingAccounts, cdrReceipts, kamailioCdrs, outbox, sipDirectory } from "./schema.ts";
import { directoryXml, notFound } from "./xml.ts";
import { kamailioLeg, parseFreeSwitchCdr } from "./cdr.ts";
import { authorizeCall } from "./policy.ts";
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
      await tx`GRANT INSERT ON telephony.kamailio_cdrs TO pbx_kamailio`;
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
  await tx`INSERT INTO telephony.billing_accounts (business_id, status, past_due_at, call_recording_through, international_calling_through, revision)
    VALUES (${b.businessId}, ${b.status}, ${b.pastDueAt}, ${b.addOns.callRecording}, ${b.addOns.internationalCalling}, ${b.revision})
    ON CONFLICT (business_id) DO UPDATE SET status = EXCLUDED.status, past_due_at = EXCLUDED.past_due_at,
      call_recording_through = EXCLUDED.call_recording_through, international_calling_through = EXCLUDED.international_calling_through, revision = EXCLUDED.revision
    WHERE telephony.billing_accounts.revision < EXCLUDED.revision`;
});
await consume(sql, "telephony", connection, "telephony.extensions", async (tx, message) => {
  if (message.type !== "extension.upserted") return;
  const e = message.payload;
  // Full snapshots, not deltas: a newer revision can safely supersede an older one.
  await tx`INSERT INTO telephony.sip_directory (id, business_id, assigned_user_id, number, display_name, sip_username, sip_ha1, enabled, revision)
    VALUES (${e.id}, ${e.businessId}, ${e.assignedUserId}, ${e.number}, ${e.displayName}, ${e.sipUsername}, ${e.sipHa1}, ${e.enabled}, ${e.revision})
    ON CONFLICT (id) DO UPDATE SET assigned_user_id = EXCLUDED.assigned_user_id, number = EXCLUDED.number,
      display_name = EXCLUDED.display_name, sip_username = EXCLUDED.sip_username, sip_ha1 = EXCLUDED.sip_ha1,
      enabled = EXCLUDED.enabled, revision = EXCLUDED.revision
    WHERE telephony.sip_directory.revision < EXCLUDED.revision AND telephony.sip_directory.business_id = EXCLUDED.business_id`;
});
startOutbox(sql, "telephony", channel);

// Kamailio writes direct-call records to a table; turn them into the same receipts and events.
async function importKamailioCdrs() {
  await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(kamailioCdrs)
      .limit(100)
      .for("update", { skipLocked: true });
    for (const row of rows) {
      const leg = kamailioLeg(row);
      const [receipt] = await tx
        .insert(cdrReceipts)
        .values({ source: leg.source, sourceLegId: leg.sourceLegId, payload: leg })
        .onConflictDoNothing()
        .returning();
      if (receipt) await tx.insert(outbox).values(event("call.leg.ended", leg.sessionId, 1, leg));
      await tx.delete(kamailioCdrs).where(eq(kamailioCdrs.id, row.id));
    }
  });
}
let importing = false;
setInterval(() => {
  if (importing) return;
  importing = true;
  importKamailioCdrs()
    .catch((error: unknown) => console.error("Kamailio call record import failed", error))
    .finally(() => {
      importing = false;
    });
}, 1_000).unref();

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
  return c.json(authorizeCall(parsed.data, policy));
});
// FreeSWITCH's curl modules send HTTP Basic; other internal callers use the Bearer token.
function requireFreeSwitch(headers: Headers) {
  const credentials = Buffer.from(`freeswitch:${requiredEnv("INTERNAL_TOKEN")}`).toString("base64");
  if (!equalSecrets(headers.get("authorization") ?? "", `Basic ${credentials}`))
    requireInternal(headers);
}
app.post("/internal/freeswitch/xml", async (c) => {
  requireFreeSwitch(c.req.raw.headers);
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
    if (
      context.startsWith("business_") &&
      (!extension || context !== `business_${extension.businessId}`)
    )
      xml = deniedDialplanXml(context);
    else if (extension && context === `business_${extension.businessId}`) {
      const [policy] = await db
        .select()
        .from(billingAccounts)
        .where(eq(billingAccounts.businessId, extension.businessId));
      if (!authorizeCall({ external: true }, policy).allowed) xml = deniedDialplanXml(context);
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
  }
  // Unknown feature routes fail closed; internal calls will be handled directly by Kamailio.
  return c.body(xml, 200, { "content-type": "application/xml" });
});
app.post("/internal/freeswitch/cdr", async (c) => {
  requireFreeSwitch(c.req.raw.headers);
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
