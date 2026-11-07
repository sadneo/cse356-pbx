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
  renderRejectDocument,
  resolveMenuDigit,
} from '@pbx/ivr';
import {
  type ExtensionFeature,
  type FeatureHop,
  type FeatureSettings,
  PUBLIC_CONTEXT,
  parseFeatureDestination,
  recordingPrefix,
  rejectBlocked,
  renderExtensionFail,
  renderExtensionRing,
  renderMailbox,
  renderOutboundWithPrefix,
  renderSimpleTransfer,
  renderUnityEmpty,
  renderUnityMain,
  renderUnityPlay,
  renderUnitySavedPrompt,
  unityMenuTarget,
} from './features';

/** The tenant fields the dialplan logic needs. */
export interface TenantRef {
  id: string;
  sipDomain: string;
  timezone: string;
  status: 'active' | 'past_due';
  internationalEnabled: boolean;
  recordingEnabled: boolean;
}

/** One immutable, published version of a flow together with the tenant that owns it. */
export interface FlowSnapshot {
  tenant: TenantRef;
  flowId: string;
  flowVersionId: string;
  /** Stored JSON; validated with `parseFlow` before it is used. */
  definition: unknown;
}

export interface MailboxMessage {
  id: string;
  folder: 'new' | 'saved';
}

export interface ExtensionRingMap {
  sipUsernames: Record<string, string>;
  simRingNumbers: Record<string, string[]>;
}

/** Data access used by the dialplan logic. The production implementation uses Postgres. */
export interface DialplanRepository {
  /** Business number lookup. `flow` is null when the number has no published flow. */
  findDid(e164: string): Promise<{ tenant: TenantRef; flow: FlowSnapshot | null } | null>;
  findTenantByDomain(domain: string): Promise<TenantRef | null>;
  findTenantById(id: string): Promise<TenantRef | null>;
  getExtension(tenantId: string, number: string): Promise<ExtensionFeature | null>;
  findExtensionByCaller(tenantId: string, fromUser: string): Promise<ExtensionFeature | null>;
  extensionRingMap(tenantId: string): Promise<ExtensionRingMap>;
  isBlocked(tenantId: string, callerE164: string): Promise<boolean>;
  loadFlowVersion(flowVersionId: string): Promise<FlowSnapshot | null>;
  /** Caller ID presented on outbound PSTN (one of the account's live numbers). */
  outboundCallerId(tenantId: string): Promise<string | null>;
  countMailbox(
    tenantId: string,
    mailbox: string,
  ): Promise<{ newCount: number; savedCount: number }>;
  listMailbox(
    tenantId: string,
    mailbox: string,
    folder: 'new' | 'saved',
  ): Promise<MailboxMessage[]>;
  getVoicemail(tenantId: string, id: string): Promise<MailboxMessage | null>;
  setVoicemailFolder(id: string, folder: 'new' | 'saved'): Promise<void>;
  deleteVoicemail(id: string): Promise<void>;
}

export interface DialplanSettings {
  kamailioSipUri: string;
  audioUrl: (assetId: string) => string;
  voicemailAudioUrl: (id: string) => string;
  recordingsDir: string;
  voicemailUploadScript: string;
  recordingUploadScript: string;
  now: () => Date;
  log?: (message: string) => void;
}

/** Reads the first non-empty parameter out of several candidates. */
function firstParam(params: URLSearchParams, ...names: string[]): string {
  for (const name of names) {
    const value = params.get(name);
    if (value) return value;
  }
  return '';
}

function featureSettings(settings: DialplanSettings): FeatureSettings {
  return {
    kamailioSipUri: settings.kamailioSipUri,
    recordingsDir: settings.recordingsDir,
    voicemailUploadScript: settings.voicemailUploadScript,
    recordingUploadScript: settings.recordingUploadScript,
    voicemailAudioUrl: settings.voicemailAudioUrl,
  };
}

function recordingActions(tenant: TenantRef, settings: DialplanSettings) {
  return tenant.recordingEnabled ? recordingPrefix(tenant.id, featureSettings(settings)) : [];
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
    recordingsDir: settings.recordingsDir,
    voicemailUploadScript: settings.voicemailUploadScript,
    allowPstn: snapshot.tenant.status !== 'past_due',
  };
}

/** Past-due accounts keep inbound ringing; PSTN legs on forward/simring are dropped. */
function restrictPstn(tenant: TenantRef, extension: ExtensionFeature): ExtensionFeature {
  if (tenant.status !== 'past_due') return extension;
  const dropExternal = extension.forwardTargetKind === 'external';
  return {
    ...extension,
    ringNumbers: [],
    forwardTargetKind: dropExternal ? null : extension.forwardTargetKind,
    forwardTarget: dropExternal ? null : extension.forwardTarget,
    forwardSipUser: dropExternal ? null : extension.forwardSipUser,
  };
}

async function withRing(
  ctx: RenderContext,
  tenantId: string,
  repo: DialplanRepository,
): Promise<RenderContext> {
  const ring = await repo.extensionRingMap(tenantId);
  const callerId = await repo.outboundCallerId(tenantId);
  return {
    ...ctx,
    simRingNumbers: ring.simRingNumbers,
    sipUsernames: ring.sipUsernames,
    callerId,
    vendorFor: pstnVendorFor,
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

async function callerIsBlocked(
  repo: DialplanRepository,
  tenantId: string,
  callerE164: string | null,
  callerRaw: string,
): Promise<boolean> {
  if (callerE164 && (await repo.isBlocked(tenantId, callerE164))) return true;
  const raw = callerRaw.trim();
  if (raw && raw !== callerE164 && (await repo.isBlocked(tenantId, raw))) return true;
  return false;
}

async function tenantFromRequest(
  params: URLSearchParams,
  host: string,
  repo: DialplanRepository,
): Promise<TenantRef | null> {
  const id = firstParam(params, 'variable_tenant_id');
  if (id) return repo.findTenantById(id);
  if (host) return repo.findTenantByDomain(host);
  return null;
}

function mailboxOf(params: URLSearchParams, fallback: string): string {
  return firstParam(params, 'variable_unity_mailbox') || fallback;
}

async function playMessage(
  destination: string,
  tenantId: string,
  messageId: string,
  phase: 'during' | 'after',
  repo: DialplanRepository,
  settings: DialplanSettings,
): Promise<string> {
  const message = await repo.getVoicemail(tenantId, messageId);
  if (!message) return renderUnityEmpty(destination);
  return renderUnityPlay({
    destination,
    messageId: message.id,
    audioUrl: settings.voicemailAudioUrl(message.id),
    phase,
    folder: message.folder,
  });
}

async function firstInFolder(
  destination: string,
  tenantId: string,
  mailbox: string,
  folder: 'new' | 'saved',
  repo: DialplanRepository,
  settings: DialplanSettings,
): Promise<string> {
  const list = await repo.listMailbox(tenantId, mailbox, folder);
  const first = list[0];
  if (!first) return renderUnityEmpty(destination);
  return playMessage(destination, tenantId, first.id, 'during', repo, settings);
}

async function afterUnityDigit(
  hop: Extract<FeatureHop, { kind: 'unity-digit' }>,
  destination: string,
  tenantId: string,
  mailbox: string,
  repo: DialplanRepository,
  settings: DialplanSettings,
): Promise<string> {
  if (hop.phase === 'during' && hop.digit === '') {
    return renderSimpleTransfer(
      destination,
      `unity~play~${hop.messageId}~after XML ${PUBLIC_CONTEXT}`,
    );
  }

  const list = await repo.listMailbox(tenantId, mailbox, hop.folder);
  const index = list.findIndex((message) => message.id === hop.messageId);
  const next = index >= 0 ? list[index + 1] : undefined;

  if (hop.digit === '1') {
    return playMessage(destination, tenantId, hop.messageId, 'during', repo, settings);
  }
  if (hop.digit === '2') await repo.setVoicemailFolder(hop.messageId, 'saved');
  if (hop.digit === '3') await repo.deleteVoicemail(hop.messageId);
  if (hop.digit === '2' || hop.digit === '3' || hop.digit === '#' || hop.digit === '##') {
    if (!next) return renderUnityEmpty(destination);
    return playMessage(destination, tenantId, next.id, 'during', repo, settings);
  }
  return renderSimpleTransfer(destination, `unity XML ${PUBLIC_CONTEXT}`);
}

async function handleHop(
  hop: FeatureHop,
  params: URLSearchParams,
  destination: string,
  tenant: TenantRef,
  repo: DialplanRepository,
  settings: DialplanSettings,
): Promise<string> {
  const reject = (code: 403 | 404 | 480 | 503) =>
    renderRejectDocument({ context: PUBLIC_CONTEXT, destination, code });
  const fromUser = firstParam(
    params,
    'variable_sip_from_user',
    'Caller-Caller-ID-Number',
    'Hunt-Caller-ID-Number',
  );
  const mailbox = mailboxOf(params, '');

  if (hop.kind === 'star98' || hop.kind === 'unity-main') {
    const extension =
      hop.kind === 'star98'
        ? await repo.findExtensionByCaller(tenant.id, fromUser)
        : mailbox
          ? await repo.getExtension(tenant.id, mailbox)
          : await repo.findExtensionByCaller(tenant.id, fromUser);
    if (!extension || !extension.voicemailEnabled) return reject(480);
    const counts = await repo.countMailbox(tenant.id, extension.number);
    return renderUnityMain({
      destination,
      tenantId: tenant.id,
      mailbox: extension.number,
      newCount: counts.newCount,
      prefix: [],
    });
  }

  if (hop.kind === 'unity-menu') {
    return renderSimpleTransfer(destination, unityMenuTarget(hop.digit));
  }
  if (hop.kind === 'unity-saved-prompt') return renderUnitySavedPrompt(destination);
  if (hop.kind === 'unity-saved-digit') {
    if (hop.digit !== '1') return renderSimpleTransfer(destination, `unity XML ${PUBLIC_CONTEXT}`);
    return firstInFolder(destination, tenant.id, mailbox, 'saved', repo, settings);
  }
  if (hop.kind === 'unity-new') {
    return firstInFolder(destination, tenant.id, mailbox, 'new', repo, settings);
  }
  if (hop.kind === 'unity-play') {
    return playMessage(destination, tenant.id, hop.messageId, hop.phase, repo, settings);
  }
  if (hop.kind === 'unity-digit') {
    return afterUnityDigit(hop, destination, tenant.id, mailbox, repo, settings);
  }

  const extension = await repo.getExtension(tenant.id, hop.number);
  if (!extension) return reject(404);
  const callerId = await repo.outboundCallerId(tenant.id);
  if (hop.kind === 'fail') {
    return renderExtensionFail({
      destination,
      tenantId: tenant.id,
      sipDomain: tenant.sipDomain,
      extension: restrictPstn(tenant, extension),
      callerId,
      vendorFor: pstnVendorFor,
      kamailioSipUri: settings.kamailioSipUri,
    });
  }
  return renderMailbox({
    destination,
    tenantId: tenant.id,
    mailbox: extension.number,
    recordingsDir: settings.recordingsDir,
    voicemailUploadScript: settings.voicemailUploadScript,
    prefix: [],
  });
}

/** A call arrives at a business number, an extension, *98, or a feature hop. */
async function lookupPublic(
  params: URLSearchParams,
  destination: string,
  repo: DialplanRepository,
  settings: DialplanSettings,
): Promise<string> {
  const reject = (code: 403 | 404 | 480 | 503) =>
    renderRejectDocument({ context: PUBLIC_CONTEXT, destination, code });

  const host = firstParam(params, 'variable_sip_req_host', 'variable_sip_to_host').toLowerCase();
  const callerRaw = firstParam(
    params,
    'Caller-Caller-ID-Number',
    'variable_effective_caller_id_number',
    'variable_sip_from_user',
  );
  const callerE164 = normalizeDialedNumber(callerRaw) ?? toE164(callerRaw);

  const hop = parseFeatureDestination(destination);
  if (hop) {
    const tenant = await tenantFromRequest(params, host, repo);
    if (!tenant) return reject(404);
    return handleHop(hop, params, destination, tenant, repo, settings);
  }

  const e164 = normalizeDialedNumber(destination) ?? toE164(destination);
  if (e164) {
    const did = await repo.findDid(e164);
    if (did) {
      if (await callerIsBlocked(repo, did.tenant.id, callerE164, callerRaw)) {
        return rejectBlocked(destination, did.tenant.id);
      }
      if (!did.flow) return reject(480);
      const flow = readFlow(did.flow, settings);
      if (!flow) return reject(503);
      const ctx = await withRing(renderContext(did.flow, flow, settings), did.tenant.id, repo);
      const document = renderEntryDocument(
        { ...ctx, prefixActions: recordingActions(did.tenant, settings) },
        { context: PUBLIC_CONTEXT, destination },
      );
      return document ?? reject(503);
    }
  }

  if (host) {
    const tenant = await repo.findTenantByDomain(host);
    if (tenant && /^[0-9]{2,6}$/.test(destination)) {
      const extension = await repo.getExtension(tenant.id, destination);
      if (extension) {
        if (await callerIsBlocked(repo, tenant.id, callerE164, callerRaw)) {
          return rejectBlocked(destination, tenant.id);
        }
        const callerId = await repo.outboundCallerId(tenant.id);
        return renderExtensionRing({
          destination,
          tenantId: tenant.id,
          sipDomain: tenant.sipDomain,
          extension: restrictPstn(tenant, extension),
          callerId,
          vendorFor: pstnVendorFor,
          kamailioSipUri: settings.kamailioSipUri,
          prefix: recordingActions(tenant, settings),
        });
      }
    }

    if (tenant && isExternalDial(destination) && e164) {
      if (tenant.status === 'past_due') return reject(403);
      const vendor = pstnVendorFor(e164);
      if (vendor === 'intl' && !tenant.internationalEnabled) return reject(403);
      const callerId = await repo.outboundCallerId(tenant.id);
      if (!callerId) return reject(480);
      return renderOutboundWithPrefix({
        context: PUBLIC_CONTEXT,
        destination,
        e164,
        vendor,
        callerId,
        sipDomain: tenant.sipDomain,
        kamailioSipUri: settings.kamailioSipUri,
        tenantId: tenant.id,
        prefix: recordingActions(tenant, settings),
      });
    }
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
  const ctx = await withRing(renderContext(snapshot, flow, settings), snapshot.tenant.id, repo);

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
