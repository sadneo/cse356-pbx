import { createHash } from "node:crypto";
import { buildDemoFlow, parseFlow } from "@pbx/ivr";
import { and, eq } from "drizzle-orm";
import { createDatabase } from "./client";
import { requireDatabaseUrl } from "./env";
import { hashPassword } from "./password";
import {
  apiKeys,
  extensions,
  freeswitchNodes,
  ivrFlowVersions,
  ivrFlows,
  memberships,
  phoneNumbers,
  plans,
  priceCatalog,
  pstnRates,
  tenants,
  users,
} from "./schema";
import { buildSipCredentialHashes } from "./sip-auth";

/** Default plan and catalog, under the spec price ceilings, so local signup has something to bill. */
const DEFAULT_PLAN = {
  name: "Starter",
  feeCents: 1000,
  includedExtensions: 2,
  includedUsMinutes: 100,
  isDefault: true,
} as const;

const DEFAULT_PRICES = {
  id: "default",
  extraExtensionCents: 1000,
  localNumberCents: 300,
  tollFreeNumberCents: 325,
  internationalAddonCents: 400,
  recordingAddonCents: 400,
  usOveragePerMinuteCents: 5,
  incomingTollFreePerMinuteCents: 5,
} as const;

/**
 * Longest-prefix vendor rates used when Course Services CSV URLs are unset (local SIPp).
 * A live fetch replaces these rows; amounts are USD per minute.
 */
const DEFAULT_RATES: { vendor: "us" | "intl"; prefix: string; ratePerMinute: string }[] = [
  { vendor: "us", prefix: "1", ratePerMinute: "0.008000" },
  { vendor: "intl", prefix: "", ratePerMinute: "0.010000" },
  { vendor: "intl", prefix: "44", ratePerMinute: "0.010000" },
  { vendor: "intl", prefix: "81", ratePerMinute: "0.020000" },
];

/**
 * Demo data for local development:
 *   - tenant "Demo Pizza" with SIP domain demo-pizza.sip.pbx.local
 *   - dashboard user owner@demo.pbx.local
 *   - extensions 101 (kitchen), 102 (counter), 103 (owner) with fixed DEV-ONLY passwords
 *   - business number +1 555 123 0001 routed to a published demo IVR flow
 *   - the FreeSWITCH node of the docker compose stack
 * Safe to run repeatedly.
 */
const DEMO = {
  tenant: {
    name: "Demo Pizza",
    slug: "demo-pizza",
    sipDomain: "demo-pizza.sip.pbx.local",
    timezone: "America/New_York",
  },
  user: { email: "owner@demo.pbx.local", name: "Demo Owner", password: "demo-password" },
  extensions: [
    { number: "101", displayName: "Kitchen", password: "demo-ext-101" },
    { number: "102", displayName: "Counter", password: "demo-ext-102" },
    { number: "103", displayName: "Owner (browser)", password: "demo-ext-103" },
  ],
  didNumber: "+15551230001",
  flowName: "Main number",
  /** Development-only API key for `/api/v1`. Never use outside the local demo. */
  apiKey: "pbx_live_demo-local-not-for-production",
} as const;

async function main(): Promise<void> {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Refusing to seed demo data with fixed passwords in production");
  }

  const { db, client } = createDatabase(requireDatabaseUrl(), { max: 1 });

  try {
    await db
      .insert(priceCatalog)
      .values(DEFAULT_PRICES)
      .onConflictDoUpdate({ target: priceCatalog.id, set: DEFAULT_PRICES });

    for (const rate of DEFAULT_RATES) {
      await db
        .insert(pstnRates)
        .values(rate)
        .onConflictDoNothing({ target: [pstnRates.vendor, pstnRates.prefix] });
    }

    const [existingPlan] = await db.select().from(plans).where(eq(plans.isDefault, true)).limit(1);
    let planId = existingPlan?.id;
    if (!planId) {
      const [created] = await db.insert(plans).values(DEFAULT_PLAN).returning({ id: plans.id });
      planId = created?.id;
    }
    if (!planId) throw new Error("Default plan was not created");

    await db
      .insert(tenants)
      .values({ ...DEMO.tenant, planId, status: "active", extraExtensionSlots: 1 })
      .onConflictDoNothing({ target: tenants.slug });
    await db
      .update(tenants)
      .set({ planId, status: "active", extraExtensionSlots: 1, updatedAt: new Date() })
      .where(eq(tenants.slug, DEMO.tenant.slug));
    const [tenant] = await db.select().from(tenants).where(eq(tenants.slug, DEMO.tenant.slug));
    if (!tenant) throw new Error("Tenant was not created");

    await db
      .insert(users)
      .values({
        email: DEMO.user.email,
        name: DEMO.user.name,
        passwordHash: await hashPassword(DEMO.user.password),
      })
      .onConflictDoNothing({ target: users.email });
    const [owner] = await db.select().from(users).where(eq(users.email, DEMO.user.email));
    if (!owner) throw new Error("User was not created");

    await db
      .insert(memberships)
      .values({ userId: owner.id, tenantId: tenant.id, role: "owner" })
      .onConflictDoNothing();

    // Credentials are refreshed on every run so the documented demo passwords keep working.
    // SIP username equals the extension number for this seed only, so existing SIPp scenarios
    // (`101@demo-pizza.sip.pbx.local`) keep working. New accounts use `sipUsernameFor`.
    for (const extension of DEMO.extensions) {
      const hashes = buildSipCredentialHashes({
        username: extension.number,
        domain: tenant.sipDomain,
        password: extension.password,
      });
      await db
        .insert(extensions)
        .values({
          tenantId: tenant.id,
          number: extension.number,
          sipUsername: extension.number,
          displayName: extension.displayName,
          ...hashes,
        })
        .onConflictDoUpdate({
          target: [extensions.tenantId, extensions.number],
          set: {
            displayName: extension.displayName,
            sipUsername: extension.number,
            ...hashes,
            enabled: true,
          },
        });
    }

    await db
      .insert(ivrFlows)
      .values({ tenantId: tenant.id, name: DEMO.flowName, description: "Demo pizza shop menu" })
      .onConflictDoNothing();
    const [flow] = await db
      .select()
      .from(ivrFlows)
      .where(and(eq(ivrFlows.tenantId, tenant.id), eq(ivrFlows.name, DEMO.flowName)));
    if (!flow) throw new Error("Flow was not created");

    const definition = buildDemoFlow({
      kitchenExtension: "101",
      counterExtension: "102",
      timezone: tenant.timezone,
    });
    const parsed = parseFlow(definition);
    if (!parsed.ok) throw new Error(`Demo flow is invalid: ${JSON.stringify(parsed.errors)}`);

    await db
      .insert(ivrFlowVersions)
      .values({
        flowId: flow.id,
        version: 1,
        definition,
        createdBy: owner.id,
      })
      .onConflictDoNothing();
    await db
      .update(ivrFlows)
      .set({ publishedVersion: 1, updatedAt: new Date() })
      .where(eq(ivrFlows.id, flow.id));

    await db
      .insert(phoneNumbers)
      .values({
        tenantId: tenant.id,
        e164: DEMO.didNumber,
        label: "Main line",
        ivrFlowId: flow.id,
      })
      .onConflictDoUpdate({
        target: phoneNumbers.e164,
        set: { ivrFlowId: flow.id, label: "Main line" },
      });

    await db
      .insert(freeswitchNodes)
      .values({ name: "fs1", host: process.env.FREESWITCH_HOST ?? "172.28.0.22", port: 5080 })
      .onConflictDoNothing({ target: freeswitchNodes.name });

    const apiKeyHash = createHash("sha256").update(DEMO.apiKey).digest("hex");
    await db
      .insert(apiKeys)
      .values({
        tenantId: tenant.id,
        name: "demo",
        tokenHash: apiKeyHash,
        prefix: DEMO.apiKey.slice(0, 16),
      })
      .onConflictDoNothing({ target: apiKeys.tokenHash });

    console.log("Seed complete.\n");
    console.log(`Dashboard login : ${DEMO.user.email} / ${DEMO.user.password}`);
    console.log(`SIP domain      : ${tenant.sipDomain}`);
    for (const extension of DEMO.extensions) {
      console.log(
        `Extension ${extension.number}   : password ${extension.password} (${extension.displayName})`,
      );
    }
    console.log(`Business number : ${DEMO.didNumber} -> flow "${DEMO.flowName}"`);
    console.log(`API key         : ${DEMO.apiKey}`);
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
