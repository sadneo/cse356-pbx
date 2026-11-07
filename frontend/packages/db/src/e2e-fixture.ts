import { canonicalJson, parseFlow, type FlowDefinitionInput } from "@pbx/ivr";
import { and, eq } from "drizzle-orm";
import { createDatabase, type Database } from "./client";
import { requireDatabaseUrl } from "./env";
import {
  callerBlocklist,
  extensionRingNumbers,
  extensions,
  ivrFlowVersions,
  ivrFlows,
  phoneNumbers,
  tenants,
} from "./schema";
import { buildSipCredentialHashes } from "./sip-auth";

/**
 * Test fixture for the SIP end-to-end tests (`pnpm e2e:sip`).
 *
 * The seeded demo flow depends on the opening hours, so its behaviour changes with the time of day.
 * The tests need a flow that behaves the same at any time, so this script adds a second business
 * number to the demo tenant (run `pnpm db:seed` first):
 *
 *   +1 555 123 0099 -> menu
 *       1 -> extension 101                       (extension 101 is the SIPp "kitchen" phone)
 *       2 -> ring group 102 + 101                (102 is offline, 101 answers)
 *       3 -> hold for 3 seconds -> extension 101
 *       4 -> extension 104, which always-forwards to 101
 *       5 -> extension 105, which simultaneous-rings a US PSTN stub
 *       9 -> voicemail
 *
 * Also inserts a blocked caller used by the DID inbound reject case.
 *
 * Safe to run repeatedly. The result is printed as one JSON line for the test runner.
 */
export const E2E_NUMBER = "+15551230099";
export const E2E_BLOCKED_CALLER = "+15559991111";
export const E2E_FORWARD_EXTENSION = "104";
export const E2E_SIMRING_EXTENSION = "105";
export const E2E_SIMRING_NUMBER = "+12015550188";
const FLOW_NAME = "E2E always open";
const TENANT_SLUG = "demo-pizza";

export function buildE2eFlow(): FlowDefinitionInput {
  return {
    schemaVersion: 1,
    entryNodeId: "menu",
    nodes: {
      menu: {
        type: "menu",
        id: "menu",
        prompt: { kind: "builtin", name: "chime" },
        timeoutMs: 6000,
        maxAttempts: 2,
        options: [
          { digit: "1", next: "kitchen" },
          { digit: "2", next: "group" },
          { digit: "3", next: "hold" },
          { digit: "4", next: "forward" },
          { digit: "5", next: "simring" },
          { digit: "9", next: "voicemail" },
        ],
        onTimeout: "voicemail",
      },
      kitchen: {
        type: "transfer",
        id: "kitchen",
        target: { kind: "extension", extension: "101" },
        ringTimeoutSec: 20,
        onNoAnswer: "voicemail",
      },
      group: {
        type: "ringGroup",
        id: "group",
        extensions: ["102", "101"],
        strategy: "simultaneous",
        ringTimeoutSec: 20,
        onNoAnswer: "voicemail",
      },
      hold: {
        type: "hold",
        id: "hold",
        announce: { kind: "builtin", name: "beep" },
        durationSec: 3,
        next: "kitchen",
      },
      forward: {
        type: "transfer",
        id: "forward",
        target: { kind: "extension", extension: E2E_FORWARD_EXTENSION },
        ringTimeoutSec: 20,
        onNoAnswer: "voicemail",
      },
      simring: {
        type: "transfer",
        id: "simring",
        target: { kind: "extension", extension: E2E_SIMRING_EXTENSION },
        ringTimeoutSec: 20,
        onNoAnswer: "voicemail",
      },
      voicemail: {
        type: "voicemail",
        id: "voicemail",
        greeting: { kind: "builtin", name: "beep" },
        mailbox: "e2e",
        maxSeconds: 20,
      },
    },
  };
}

async function upsertExtension(
  db: Database,
  tenantId: string,
  sipDomain: string,
  input: {
    number: string;
    displayName: string;
    password: string;
    forwardMode?: "none" | "always" | "busy" | "no_answer";
    forwardTargetKind?: "extension" | "external" | null;
    forwardTarget?: string | null;
  },
) {
  const hashes = buildSipCredentialHashes({
    username: input.number,
    domain: sipDomain,
    password: input.password,
  });
  await db
    .insert(extensions)
    .values({
      tenantId,
      number: input.number,
      sipUsername: input.number,
      displayName: input.displayName,
      forwardMode: input.forwardMode ?? "none",
      forwardTargetKind: input.forwardTargetKind ?? null,
      forwardTarget: input.forwardTarget ?? null,
      ...hashes,
    })
    .onConflictDoUpdate({
      target: [extensions.tenantId, extensions.number],
      set: {
        displayName: input.displayName,
        sipUsername: input.number,
        forwardMode: input.forwardMode ?? "none",
        forwardTargetKind: input.forwardTargetKind ?? null,
        forwardTarget: input.forwardTarget ?? null,
        ...hashes,
        enabled: true,
      },
    });
  const [row] = await db
    .select()
    .from(extensions)
    .where(and(eq(extensions.tenantId, tenantId), eq(extensions.number, input.number)))
    .limit(1);
  if (!row) throw new Error(`Extension ${input.number} was not created`);
  return row;
}

async function main(): Promise<void> {
  const { db, client } = createDatabase(requireDatabaseUrl(), { max: 1 });
  try {
    const [tenant] = await db.select().from(tenants).where(eq(tenants.slug, TENANT_SLUG));
    if (!tenant) throw new Error("Demo tenant not found. Run `pnpm db:seed` first.");

    const definition = buildE2eFlow();
    const parsed = parseFlow(definition);
    if (!parsed.ok) throw new Error(`E2E flow is invalid: ${JSON.stringify(parsed.errors)}`);

    await upsertExtension(db, tenant.id, tenant.sipDomain, {
      number: E2E_FORWARD_EXTENSION,
      displayName: "E2E always-forward to kitchen",
      password: "demo-ext-104",
      forwardMode: "always",
      forwardTargetKind: "extension",
      forwardTarget: "101",
    });
    const simring = await upsertExtension(db, tenant.id, tenant.sipDomain, {
      number: E2E_SIMRING_EXTENSION,
      displayName: "E2E simultaneous ring to PSTN",
      password: "demo-ext-105",
    });
    await db.delete(extensionRingNumbers).where(eq(extensionRingNumbers.extensionId, simring.id));
    await db
      .insert(extensionRingNumbers)
      .values({ extensionId: simring.id, e164: E2E_SIMRING_NUMBER });

    await db
      .insert(callerBlocklist)
      .values({ tenantId: tenant.id, callerE164: E2E_BLOCKED_CALLER })
      .onConflictDoNothing();

    await db
      .insert(ivrFlows)
      .values({ tenantId: tenant.id, name: FLOW_NAME, description: "Fixture for pnpm e2e:sip" })
      .onConflictDoNothing();
    const [flow] = await db
      .select()
      .from(ivrFlows)
      .where(and(eq(ivrFlows.tenantId, tenant.id), eq(ivrFlows.name, FLOW_NAME)));
    if (!flow) throw new Error("E2E flow was not created");

    // Versions are immutable, so a changed fixture becomes a new version.
    const versions = await db
      .select()
      .from(ivrFlowVersions)
      .where(eq(ivrFlowVersions.flowId, flow.id));
    const current = versions.find((version) => version.version === flow.publishedVersion);
    let published = flow.publishedVersion;
    if (!current || canonicalJson(current.definition) !== canonicalJson(definition)) {
      published = versions.reduce((max, version) => Math.max(max, version.version), 0) + 1;
      await db.insert(ivrFlowVersions).values({ flowId: flow.id, version: published, definition });
      await db
        .update(ivrFlows)
        .set({ publishedVersion: published, updatedAt: new Date() })
        .where(eq(ivrFlows.id, flow.id));
    }

    await db
      .insert(phoneNumbers)
      .values({ tenantId: tenant.id, e164: E2E_NUMBER, label: "E2E fixture", ivrFlowId: flow.id })
      .onConflictDoUpdate({
        target: phoneNumbers.e164,
        set: { ivrFlowId: flow.id, label: "E2E fixture" },
      });

    console.log(
      JSON.stringify({
        number: E2E_NUMBER,
        blockedCaller: E2E_BLOCKED_CALLER,
        forwardExtension: E2E_FORWARD_EXTENSION,
        simRingExtension: E2E_SIMRING_EXTENSION,
        simRingNumber: E2E_SIMRING_NUMBER,
        tenantId: tenant.id,
        sipDomain: tenant.sipDomain,
        flowId: flow.id,
        publishedVersion: published,
      }),
    );
  } finally {
    await client.end();
  }
}

if (!process.env.VITEST) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
