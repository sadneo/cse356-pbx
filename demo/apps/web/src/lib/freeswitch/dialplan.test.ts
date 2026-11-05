import { buildDemoFlow, encodeDigitDestination, encodeNodeDestination } from '@pbx/ivr';
import { describe, expect, it } from 'vitest';
import {
  type DialplanRepository,
  type DialplanSettings,
  type FlowSnapshot,
  type TenantRef,
  buildDialplanResponse,
} from './dialplan';

const tenant: TenantRef = {
  id: '11111111-1111-4111-8111-111111111111',
  sipDomain: 'pizza.sip.pbx.local',
  timezone: 'America/New_York',
  internationalEnabled: false,
};
const flowVersionId = '22222222-2222-4222-8222-222222222222';

const snapshot = (definition: unknown): FlowSnapshot => ({
  tenant,
  flowId: '33333333-3333-4333-8333-333333333333',
  flowVersionId,
  definition,
});

const demoDefinition = buildDemoFlow({
  kitchenExtension: '101',
  counterExtension: '102',
  timezone: 'America/New_York',
});

function repository(overrides: Partial<DialplanRepository> = {}): DialplanRepository {
  return {
    findDid: async (e164) =>
      e164 === '+15551230001' ? { tenant, flow: snapshot(demoDefinition) } : null,
    findTenantByDomain: async (domain) => (domain === tenant.sipDomain ? tenant : null),
    extensionExists: async (tenantId, number) => tenantId === tenant.id && number === '101',
    loadFlowVersion: async (id) => (id === flowVersionId ? snapshot(demoDefinition) : null),
    outboundCallerId: async (tenantId) => (tenantId === tenant.id ? '+15551230001' : null),
    ...overrides,
  };
}

const settings: DialplanSettings = {
  kamailioSipUri: 'sip:172.28.0.20:5070',
  audioUrl: (assetId) => `http://fs-web/audio/${assetId}.wav`,
  // 2026-01-07 is a Wednesday; 15:00 UTC is 10:00 in New York, so the shop is open.
  now: () => new Date('2026-01-07T17:00:00Z'),
};

function request(fields: Record<string, string>): URLSearchParams {
  return new URLSearchParams({ section: 'dialplan', ...fields });
}

describe('buildDialplanResponse: business numbers', () => {
  it('runs the published flow for a known number', async () => {
    const xml = await buildDialplanResponse(
      request({
        'Hunt-Context': 'public',
        'Hunt-Destination-Number': '+15551230001',
        variable_sip_req_host: tenant.sipDomain,
      }),
      repository(),
      settings,
    );
    expect(xml).toContain('<context name="public">');
    expect(xml).toContain(`tenant_id=${tenant.id}`);
    expect(xml).toContain(`ivr_flow_version_id=${flowVersionId}`);
    // The entry node of the demo flow is the opening hours check, which sends open calls to the menu.
    expect(xml).toContain(encodeNodeDestination(flowVersionId, 'main-menu'));
  });

  it('matches numbers delivered without the plus sign', async () => {
    const xml = await buildDialplanResponse(
      request({ 'Hunt-Context': 'public', 'Hunt-Destination-Number': '15551230001' }),
      repository(),
      settings,
    );
    expect(xml).toContain('tenant_id=');
  });

  it('answers 480 when the number has no published flow', async () => {
    const xml = await buildDialplanResponse(
      request({ 'Hunt-Context': 'public', 'Hunt-Destination-Number': '+15551230001' }),
      repository({ findDid: async () => ({ tenant, flow: null }) }),
      settings,
    );
    expect(xml).toContain('application="respond" data="480"');
  });

  it('answers 503 when the stored flow is broken', async () => {
    const logs: string[] = [];
    const xml = await buildDialplanResponse(
      request({ 'Hunt-Context': 'public', 'Hunt-Destination-Number': '+15551230001' }),
      repository({ findDid: async () => ({ tenant, flow: snapshot({ nonsense: true }) }) }),
      { ...settings, log: (message) => logs.push(message) },
    );
    expect(xml).toContain('application="respond" data="503"');
    expect(logs[0]).toContain('is invalid');
  });

  it('answers 404 for unknown numbers', async () => {
    const xml = await buildDialplanResponse(
      request({ 'Hunt-Context': 'public', 'Hunt-Destination-Number': '+15559999999' }),
      repository(),
      settings,
    );
    expect(xml).toContain('application="respond" data="404"');
  });
});

describe('buildDialplanResponse: outbound PSTN', () => {
  it('bridges a 10-digit US number through Kamailio with the account caller ID', async () => {
    const xml = await buildDialplanResponse(
      request({
        'Hunt-Context': 'public',
        'Hunt-Destination-Number': '2015550101',
        variable_sip_req_host: tenant.sipDomain,
      }),
      repository(),
      settings,
    );
    expect(xml).toContain('sip_h_X-Pbx-Vendor=us');
    expect(xml).toContain('origination_caller_id_number=+15551230001');
    expect(xml).toContain(
      'sofia/internal/+12015550101@pizza.sip.pbx.local;fs_path=sip:172.28.0.20:5070',
    );
  });

  it('rejects international dials when the add-on is off', async () => {
    const xml = await buildDialplanResponse(
      request({
        'Hunt-Context': 'public',
        'Hunt-Destination-Number': '+442071838750',
        variable_sip_req_host: tenant.sipDomain,
      }),
      repository(),
      settings,
    );
    expect(xml).toContain('application="respond" data="403"');
  });

  it('sends other +1 countries to the international vendor when the add-on is on', async () => {
    const xml = await buildDialplanResponse(
      request({
        'Hunt-Context': 'public',
        'Hunt-Destination-Number': '+14165550101',
        variable_sip_req_host: tenant.sipDomain,
      }),
      repository({
        findTenantByDomain: async () => ({ ...tenant, internationalEnabled: true }),
      }),
      settings,
    );
    expect(xml).toContain('sip_h_X-Pbx-Vendor=intl');
    expect(xml).toContain('sofia/internal/+14165550101@');
  });
});

describe('buildDialplanResponse: extensions', () => {
  it('answers 480 for a known extension nobody has registered', async () => {
    const xml = await buildDialplanResponse(
      request({
        'Hunt-Context': 'public',
        'Hunt-Destination-Number': '101',
        variable_sip_req_host: tenant.sipDomain.toUpperCase(),
      }),
      repository(),
      settings,
    );
    expect(xml).toContain('application="respond" data="480"');
  });

  it('answers 404 for an extension of another tenant', async () => {
    const xml = await buildDialplanResponse(
      request({
        'Hunt-Context': 'public',
        'Hunt-Destination-Number': '101',
        variable_sip_req_host: 'other.sip.pbx.local',
      }),
      repository(),
      settings,
    );
    expect(xml).toContain('application="respond" data="404"');
  });
});

describe('buildDialplanResponse: IVR nodes', () => {
  it('renders a single node', async () => {
    const destination = encodeNodeDestination(flowVersionId, 'kitchen');
    const xml = await buildDialplanResponse(
      request({ 'Hunt-Context': 'nodes', 'Hunt-Destination-Number': destination }),
      repository(),
      settings,
    );
    expect(xml).toContain('<context name="nodes">');
    expect(xml).toContain('sofia/internal/101@pizza.sip.pbx.local;fs_path=sip:172.28.0.20:5070');
  });

  it('resolves a pressed digit to the next node', async () => {
    const destination = encodeDigitDestination(flowVersionId, 'main-menu', '1');
    const xml = await buildDialplanResponse(
      request({ 'Hunt-Context': 'nodes', 'Hunt-Destination-Number': destination }),
      repository(),
      settings,
    );
    expect(xml).toContain(`${encodeNodeDestination(flowVersionId, 'kitchen')} XML nodes`);
  });

  it('falls back to the timeout target when the digit is empty', async () => {
    const destination = encodeDigitDestination(flowVersionId, 'main-menu', '');
    const xml = await buildDialplanResponse(
      request({ 'Hunt-Context': 'nodes', 'Hunt-Destination-Number': destination }),
      repository(),
      settings,
    );
    expect(xml).toContain(`${encodeNodeDestination(flowVersionId, 'counter-group')} XML nodes`);
  });

  it('hangs up when a digit has no target and the menu has no timeout target', async () => {
    const definition = buildDemoFlow({
      kitchenExtension: '101',
      counterExtension: '102',
      timezone: 'UTC',
    }) as { nodes: Record<string, { onTimeout?: string }> };
    delete definition.nodes['main-menu']?.onTimeout;
    const destination = encodeDigitDestination(flowVersionId, 'main-menu', '7');
    const xml = await buildDialplanResponse(
      request({ 'Hunt-Context': 'nodes', 'Hunt-Destination-Number': destination }),
      repository({ loadFlowVersion: async () => snapshot(definition) }),
      settings,
    );
    expect(xml).toContain('application="hangup"');
  });

  it('answers not found for unknown versions and nodes', async () => {
    const unknownVersion = encodeNodeDestination('44444444-4444-4444-8444-444444444444', 'kitchen');
    const unknownNode = encodeNodeDestination(flowVersionId, 'does-not-exist');
    for (const destination of [unknownVersion, unknownNode, 'garbage']) {
      const xml = await buildDialplanResponse(
        request({ 'Hunt-Context': 'nodes', 'Hunt-Destination-Number': destination }),
        repository(),
        settings,
      );
      expect(xml).toContain('status="not found"');
    }
  });
});

describe('buildDialplanResponse: other requests', () => {
  it('ignores non-dialplan sections and unknown contexts', async () => {
    const directory = new URLSearchParams({ section: 'directory' });
    const unknownContext = request({
      'Hunt-Context': 'default',
      'Hunt-Destination-Number': '1000',
    });
    expect(await buildDialplanResponse(directory, repository(), settings)).toContain('not found');
    expect(await buildDialplanResponse(unknownContext, repository(), settings)).toContain(
      'not found',
    );
  });

  it('falls back to the caller context fields when the hunt fields are missing', async () => {
    const xml = await buildDialplanResponse(
      request({ 'Caller-Context': 'public', 'Caller-Destination-Number': '+15551230001' }),
      repository(),
      settings,
    );
    expect(xml).toContain('tenant_id=');
  });
});
