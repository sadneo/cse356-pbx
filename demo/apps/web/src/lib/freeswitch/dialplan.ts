import { isExternalDial, normalizeDialedNumber, pstnVendorFor, toE164 } from '@pbx/db';
import {
  NODES_CONTEXT,
  type FlowDefinition,
  type RenderContext,
  dialplanDocument,
  encodeNodeDestination,
  notFoundDocument,
  parseDestination,
  parseFlow,
  renderEntryDocument,
  renderNodeDocument,
  renderOutboundDocument,
  renderRejectDocument,
  resolveMenuDigit,
} from '@pbx/ivr';

/** The tenant fields the dialplan logic needs. */
export interface TenantRef {
  id: string;
  sipDomain: string;
  timezone: string;
  internationalEnabled: boolean;
}

/** One immutable, published version of a flow together with the tenant that owns it. */
export interface FlowSnapshot {
  tenant: TenantRef;
  flowId: string;
  flowVersionId: string;
  /** Stored JSON; validated with `parseFlow` before it is used. */
  definition: unknown;
}

/** Data access used by the dialplan logic. The production implementation uses Postgres. */
export interface DialplanRepository {
  /** Business number lookup. `flow` is null when the number has no published flow. */
  findDid(e164: string): Promise<{ tenant: TenantRef; flow: FlowSnapshot | null } | null>;
  findTenantByDomain(domain: string): Promise<TenantRef | null>;
  extensionExists(tenantId: string, number: string): Promise<boolean>;
  loadFlowVersion(flowVersionId: string): Promise<FlowSnapshot | null>;
  /** Caller ID presented on outbound PSTN (one of the account's live numbers). */
  outboundCallerId(tenantId: string): Promise<string | null>;
}

export interface DialplanSettings {
  kamailioSipUri: string;
  audioUrl: (assetId: string) => string;
  now: () => Date;
  log?: (message: string) => void;
}

const PUBLIC_CONTEXT = 'public';

/** Reads the first non-empty parameter out of several candidates. */
function firstParam(params: URLSearchParams, ...names: string[]): string {
  for (const name of names) {
    const value = params.get(name);
    if (value) return value;
  }
  return '';
}

function renderContext(
  snapshot: FlowSnapshot,
  flow: FlowDefinition,
  settings: DialplanSettings,
): RenderContext {
  return {
    tenantId: snapshot.tenant.id,
    sipDomain: snapshot.tenant.sipDomain,
    flowId: snapshot.flowId,
    flowVersionId: snapshot.flowVersionId,
    flow,
    kamailioSipUri: settings.kamailioSipUri,
    audioUrl: settings.audioUrl,
    now: settings.now(),
  };
}

/** Validates the stored definition; a broken flow must never crash or confuse FreeSWITCH. */
function readFlow(snapshot: FlowSnapshot, settings: DialplanSettings): FlowDefinition | null {
  const parsed = parseFlow(snapshot.definition);
  if (!parsed.ok) {
    settings.log?.(
      `flow version ${snapshot.flowVersionId} is invalid: ${parsed.errors.map((issue) => issue.message).join('; ')}`,
    );
    return null;
  }
  return parsed.flow;
}

/** A call arrives at a business number or at an extension that Kamailio could not reach directly. */
async function lookupPublic(
  params: URLSearchParams,
  destination: string,
  repo: DialplanRepository,
  settings: DialplanSettings,
): Promise<string> {
  const reject = (code: 403 | 404 | 480 | 503) =>
    renderRejectDocument({ context: PUBLIC_CONTEXT, destination, code });

  const e164 = normalizeDialedNumber(destination) ?? toE164(destination);
  if (e164) {
    const did = await repo.findDid(e164);
    if (did) {
      if (!did.flow) return reject(480);
      const flow = readFlow(did.flow, settings);
      if (!flow) return reject(503);
      const document = renderEntryDocument(renderContext(did.flow, flow, settings), {
        context: PUBLIC_CONTEXT,
        destination,
      });
      return document ?? reject(503);
    }
  }

  // Extension numbers are only valid inside the tenant of the calling domain. Kamailio already
  // connects registered extensions directly, so reaching this point means nobody is registered.
  const host = firstParam(params, 'variable_sip_req_host', 'variable_sip_to_host').toLowerCase();
  if (host && /^[0-9*#]{2,10}$/.test(destination)) {
    const tenant = await repo.findTenantByDomain(host);
    if (tenant && (await repo.extensionExists(tenant.id, destination))) return reject(480);
  }

  if (host && isExternalDial(destination) && e164) {
    const tenant = await repo.findTenantByDomain(host);
    if (!tenant) return reject(404);
    const vendor = pstnVendorFor(e164);
    if (vendor === 'intl' && !tenant.internationalEnabled) return reject(403);
    const callerId = await repo.outboundCallerId(tenant.id);
    if (!callerId) return reject(480);
    return renderOutboundDocument({
      context: PUBLIC_CONTEXT,
      destination,
      e164,
      vendor,
      callerId,
      sipDomain: tenant.sipDomain,
      kamailioSipUri: settings.kamailioSipUri,
    });
  }
  return reject(404);
}

/** FreeSWITCH asks for one IVR node (`node~...`) or for the target of a pressed digit (`dig~...`). */
async function lookupNodes(
  destination: string,
  repo: DialplanRepository,
  settings: DialplanSettings,
): Promise<string> {
  const parsed = parseDestination(destination);
  if (!parsed) return notFoundDocument();

  const snapshot = await repo.loadFlowVersion(parsed.flowVersionId);
  if (!snapshot) return notFoundDocument();
  const flow = readFlow(snapshot, settings);
  if (!flow) return notFoundDocument();
  const ctx = renderContext(snapshot, flow, settings);

  if (parsed.kind === 'node') {
    return renderNodeDocument(ctx, parsed.nodeId, destination) ?? notFoundDocument();
  }

  const menu = flow.nodes[parsed.menuNodeId];
  if (!menu || menu.type !== 'menu') return notFoundDocument();
  const next = resolveMenuDigit(menu, parsed.digit);
  return dialplanDocument({
    context: NODES_CONTEXT,
    extensionName: `digit-${parsed.menuNodeId}`,
    destination,
    actions: next
      ? [
          {
            application: 'transfer',
            data: `${encodeNodeDestination(parsed.flowVersionId, next)} XML ${NODES_CONTEXT}`,
          },
        ]
      : [{ application: 'hangup', data: 'NORMAL_CLEARING' }],
  });
}

/**
 * Answers one mod_xml_curl dialplan request. `params` is the form body FreeSWITCH POSTs. The result
 * is always a complete XML document; "not found" makes FreeSWITCH use its static fallback dialplan.
 */
export async function buildDialplanResponse(
  params: URLSearchParams,
  repo: DialplanRepository,
  settings: DialplanSettings,
): Promise<string> {
  if (params.get('section') !== 'dialplan') return notFoundDocument();

  const context = firstParam(params, 'Hunt-Context', 'Caller-Context', 'key_value');
  const destination = firstParam(params, 'Hunt-Destination-Number', 'Caller-Destination-Number');
  if (!destination) return notFoundDocument();

  if (context === NODES_CONTEXT) return lookupNodes(destination, repo, settings);
  if (context === PUBLIC_CONTEXT) return lookupPublic(params, destination, repo, settings);
  return notFoundDocument();
}
