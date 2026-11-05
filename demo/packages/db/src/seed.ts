import { parseFlow, type FlowDefinitionInput } from '@pbx/ivr';
import { and, eq } from 'drizzle-orm';
import { createDatabase } from './client';
import { requireDatabaseUrl } from './env';
import { hashPassword } from './password';
import {
  extensions,
  freeswitchNodes,
  ivrFlowVersions,
  ivrFlows,
  memberships,
  phoneNumbers,
  tenants,
  users,
} from './schema';
import { buildSipCredentialHashes } from './sip-auth';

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
    name: 'Demo Pizza',
    slug: 'demo-pizza',
    sipDomain: 'demo-pizza.sip.pbx.local',
    timezone: 'America/New_York',
  },
  user: { email: 'owner@demo.pbx.local', name: 'Demo Owner', password: 'demo-password' },
  extensions: [
    { number: '101', displayName: 'Kitchen', password: 'demo-ext-101' },
    { number: '102', displayName: 'Counter', password: 'demo-ext-102' },
    { number: '103', displayName: 'Owner (browser)', password: 'demo-ext-103' },
  ],
  didNumber: '+15551230001',
  flowName: 'Main number',
} as const;

/** Pizza-shop menu used by seed until `@pbx/ivr` owns `buildDemoFlow`. */
function demoFlowDefinition(timezone: string): FlowDefinitionInput {
  return {
    schemaVersion: 1,
    entryNodeId: 'hours',
    nodes: {
      hours: {
        type: 'hours',
        id: 'hours',
        label: 'Opening hours',
        timezone,
        windows: [
          { days: ['mon', 'tue', 'wed', 'thu', 'sun'], open: '10:00', close: '22:00' },
          { days: ['fri', 'sat'], open: '10:00', close: '24:00' },
        ],
        open: 'main-menu',
        closed: 'closed-message',
      },
      'main-menu': {
        type: 'menu',
        id: 'main-menu',
        label: 'Main menu',
        prompt: { kind: 'builtin', name: 'chime' },
        options: [
          { digit: '1', next: 'kitchen' },
          { digit: '2', next: 'counter-group' },
          { digit: '3', next: 'please-hold' },
          { digit: '9', next: 'voicemail' },
        ],
        onTimeout: 'counter-group',
      },
      kitchen: {
        type: 'transfer',
        id: 'kitchen',
        label: 'Kitchen phone',
        target: { kind: 'extension', extension: '101' },
        onNoAnswer: 'voicemail',
      },
      'counter-group': {
        type: 'ringGroup',
        id: 'counter-group',
        label: 'Counter and kitchen',
        extensions: ['102', '101'],
        strategy: 'simultaneous',
        onNoAnswer: 'voicemail',
      },
      'please-hold': {
        type: 'hold',
        id: 'please-hold',
        label: 'Hold with music',
        announce: { kind: 'builtin', name: 'chime' },
        durationSec: 15,
        next: 'counter-group',
      },
      voicemail: {
        type: 'voicemail',
        id: 'voicemail',
        label: 'Leave a message',
        mailbox: 'general',
      },
      'closed-message': {
        type: 'play',
        id: 'closed-message',
        label: 'We are closed',
        audio: { kind: 'builtin', name: 'chime' },
        next: 'voicemail',
      },
    },
  };
}

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to seed demo data with fixed passwords in production');
  }

  const { db, client } = createDatabase(requireDatabaseUrl(), { max: 1 });

  try {
    await db.insert(tenants).values(DEMO.tenant).onConflictDoNothing({ target: tenants.slug });
    const [tenant] = await db.select().from(tenants).where(eq(tenants.slug, DEMO.tenant.slug));
    if (!tenant) throw new Error('Tenant was not created');

    await db
      .insert(users)
      .values({
        email: DEMO.user.email,
        name: DEMO.user.name,
        passwordHash: await hashPassword(DEMO.user.password),
      })
      .onConflictDoNothing({ target: users.email });
    const [owner] = await db.select().from(users).where(eq(users.email, DEMO.user.email));
    if (!owner) throw new Error('User was not created');

    await db
      .insert(memberships)
      .values({ userId: owner.id, tenantId: tenant.id, role: 'owner' })
      .onConflictDoNothing();

    // Credentials are refreshed on every run so the documented demo passwords keep working.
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
          displayName: extension.displayName,
          ...hashes,
        })
        .onConflictDoUpdate({
          target: [extensions.tenantId, extensions.number],
          set: { displayName: extension.displayName, ...hashes, enabled: true },
        });
    }

    await db
      .insert(ivrFlows)
      .values({ tenantId: tenant.id, name: DEMO.flowName, description: 'Demo pizza shop menu' })
      .onConflictDoNothing();
    const [flow] = await db
      .select()
      .from(ivrFlows)
      .where(and(eq(ivrFlows.tenantId, tenant.id), eq(ivrFlows.name, DEMO.flowName)));
    if (!flow) throw new Error('Flow was not created');

    const definition = demoFlowDefinition(tenant.timezone);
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
        label: 'Main line',
        ivrFlowId: flow.id,
      })
      .onConflictDoUpdate({
        target: phoneNumbers.e164,
        set: { ivrFlowId: flow.id, label: 'Main line' },
      });

    await db
      .insert(freeswitchNodes)
      .values({ name: 'fs1', host: process.env.FREESWITCH_HOST ?? '172.28.0.22', port: 5080 })
      .onConflictDoNothing({ target: freeswitchNodes.name });

    console.log('Seed complete.\n');
    console.log(`Dashboard login : ${DEMO.user.email} / ${DEMO.user.password}`);
    console.log(`SIP domain      : ${tenant.sipDomain}`);
    for (const extension of DEMO.extensions) {
      console.log(
        `Extension ${extension.number}   : password ${extension.password} (${extension.displayName})`,
      );
    }
    console.log(`Business number : ${DEMO.didNumber} -> flow "${DEMO.flowName}"`);
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
