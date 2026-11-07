import { NODES_CONTEXT, encodeDigitDestination, encodeNodeDestination } from "./destinations";
import type { FlowDefinition } from "./flow";
import { isOpenAt } from "./hours";
import type {
  AudioRef,
  BuiltinSound,
  FlowNode,
  HangupNode,
  HoldNode,
  HoursNode,
  MenuNode,
  PlayNode,
  RingGroupNode,
  TransferNode,
  VoicemailNode,
} from "./nodes";
import { type DialplanAction, dialplanDocument, escapeRegex } from "./xml";

/** Everything the renderer needs to turn one node of a flow into FreeSWITCH XML. */
export interface RenderContext {
  tenantId: string;
  /** SIP domain of the tenant, used as the host part of extension URIs (for example `pizza.sip.pbx.local`). */
  sipDomain: string;
  flowId: string;
  flowVersionId: string;
  flow: FlowDefinition;
  /** Kamailio's internal SIP URI. All bridged legs are routed through it (`;fs_path=`). */
  kamailioSipUri: string;
  /** Returns a URL FreeSWITCH can fetch (http_cache) for an uploaded audio asset. */
  audioUrl: (assetId: string) => string;
  /** Current time, injected so opening hours are testable. */
  now: Date;
  /** Where FreeSWITCH writes voicemail recordings before upload. */
  recordingsDir?: string;
  /** Script that uploads a finished recording to the app. */
  voicemailUploadScript?: string;
  /** FreeSWITCH stream used for hold music and ringback. */
  holdMusicStream?: string;
  /** Extra E.164 numbers that ring with each extension (simultaneous ring). */
  simRingNumbers?: Record<string, string[]>;
  /** Maps extension short codes to REGISTER usernames (globally unique). */
  sipUsernames?: Record<string, string>;
  /** Caller ID presented on simultaneous-ring PSTN legs. */
  callerId?: string | null;
  /** Classifies extra ring numbers so Kamailio picks the US vs international vendor. */
  vendorFor?: (e164: string) => "us" | "intl";
  /** Prepended to the entry document (call recording). */
  prefixActions?: DialplanAction[];
  /** When false, IVR transfers to PSTN are rejected (past-due accounts). */
  allowPstn?: boolean;
}

const DEFAULT_RECORDINGS_DIR = "/var/lib/freeswitch/recordings";
const DEFAULT_UPLOAD_SCRIPT = "/usr/local/bin/upload-voicemail.sh";
const DEFAULT_HOLD_STREAM = "local_stream://moh";

/** FreeSWITCH tone_stream definitions for the built-in sounds. */
const BUILTIN_SOUND_URIS: Record<BuiltinSound, string> = {
  beep: "tone_stream://%(400,0,1000)",
  chime: "tone_stream://%(150,30,784);%(300,0,1047)",
  ringback: "tone_stream://%(1000,0,440,480)",
  silence: "silence_stream://500",
};

/** Converts an audio reference into something `playback`/`play_and_get_digits` accepts. */
export function audioToUri(ref: AudioRef, ctx: Pick<RenderContext, "audioUrl">): string {
  return ref.kind === "asset" ? ctx.audioUrl(ref.assetId) : BUILTIN_SOUND_URIS[ref.name];
}

const nodeTarget = (ctx: RenderContext, nodeId: string): string =>
  `${encodeNodeDestination(ctx.flowVersionId, nodeId)} XML ${NODES_CONTEXT}`;

const transferToNode = (ctx: RenderContext, nodeId: string): DialplanAction => ({
  application: "transfer",
  data: nodeTarget(ctx, nodeId),
});

/** Legs are always created through Kamailio so signaling and media policy stay centralized. */
function extensionLeg(ctx: RenderContext, extension: string): string {
  const user = ctx.sipUsernames?.[extension] ?? extension;
  return `sofia/internal/${user}@${ctx.sipDomain};fs_path=${ctx.kamailioSipUri}`;
}

function externalLeg(ctx: RenderContext, number: string): string {
  const vars: string[] = [];
  const vendor = ctx.vendorFor?.(number);
  if (vendor) vars.push(`sip_h_X-Pbx-Vendor=${vendor}`);
  if (ctx.callerId) vars.push(`origination_caller_id_number=${ctx.callerId}`);
  const sofia = `sofia/internal/${number}@${ctx.sipDomain};fs_path=${ctx.kamailioSipUri}`;
  return vars.length > 0 ? `[${vars.join(",")}]${sofia}` : sofia;
}

/** Registered devices plus any simultaneous-ring PSTN numbers, comma-separated. */
export function extensionBridgeData(ctx: RenderContext, extension: string): string {
  const extras = (ctx.simRingNumbers?.[extension] ?? []).map((number) => externalLeg(ctx, number));
  return [extensionLeg(ctx, extension), ...extras].join(",");
}

function menuActions(ctx: RenderContext, node: MenuNode): DialplanAction[] {
  const digits = node.options.map((option) => escapeRegex(option.digit)).join("");
  const invalid = node.invalidPrompt
    ? audioToUri(node.invalidPrompt, ctx)
    : BUILTIN_SOUND_URIS.beep;

  return [
    { application: "answer" },
    // Clear a stale answer from an earlier visit to a menu in the same call.
    { application: "unset", data: "ivr_digit" },
    {
      application: "play_and_get_digits",
      // min max tries timeout terminators prompt invalid var regex digit_timeout
      data: [
        1,
        1,
        node.maxAttempts,
        node.timeoutMs,
        "none",
        audioToUri(node.prompt, ctx),
        invalid,
        "ivr_digit",
        `^[${digits}]$`,
        3000,
      ].join(" "),
    },
    {
      application: "transfer",
      data: `${encodeDigitDestination(ctx.flowVersionId, node.id, "${ivr_digit}")} XML ${NODES_CONTEXT}`,
    },
  ];
}

function playActions(ctx: RenderContext, node: PlayNode): DialplanAction[] {
  return [
    { application: "answer" },
    { application: "playback", data: audioToUri(node.audio, ctx) },
    node.next ? transferToNode(ctx, node.next) : { application: "hangup" },
  ];
}

/** Common settings for bridging so failures fall through to the next dialplan action. */
function bridgeSettings(ctx: RenderContext, ringTimeoutSec: number): DialplanAction[] {
  const hold = ctx.holdMusicStream ?? DEFAULT_HOLD_STREAM;
  return [
    { application: "answer" },
    { application: "set", data: "hangup_after_bridge=true" },
    // When nobody answers, `bridge` returns and the next action runs (fallback node or hangup).
    { application: "set", data: "continue_on_fail=true" },
    { application: "set", data: `call_timeout=${ringTimeoutSec}` },
    // The caller is already answered, so play music instead of silence while the staff phone rings.
    { application: "set", data: "ignore_early_media=true" },
    { application: "set", data: `ringback=${hold}` },
    { application: "set", data: `transfer_ringback=${hold}` },
  ];
}

function afterBridge(ctx: RenderContext, onNoAnswer: string | undefined): DialplanAction {
  return onNoAnswer ? transferToNode(ctx, onNoAnswer) : { application: "hangup" };
}

function transferActions(ctx: RenderContext, node: TransferNode): DialplanAction[] {
  if (node.target.kind === "extension") {
    return [
      ...bridgeSettings(ctx, node.ringTimeoutSec),
      { application: "bridge", data: extensionBridgeData(ctx, node.target.extension) },
      afterBridge(ctx, node.onNoAnswer),
    ];
  }
  if (ctx.allowPstn === false) {
    return [{ application: "respond", data: "403" }];
  }
  return [
    ...bridgeSettings(ctx, node.ringTimeoutSec),
    { application: "set", data: `pbx_bill_number=${node.target.number}` },
    { application: "bridge", data: externalLeg(ctx, node.target.number) },
    afterBridge(ctx, node.onNoAnswer),
  ];
}

function ringGroupActions(ctx: RenderContext, node: RingGroupNode): DialplanAction[] {
  const legs = node.extensions.map((extension) => extensionBridgeData(ctx, extension));
  // "," rings all legs at once, "|" tries them one after another.
  const separator = node.strategy === "simultaneous" ? "," : "|";
  return [
    ...bridgeSettings(ctx, node.ringTimeoutSec),
    { application: "bridge", data: legs.join(separator) },
    afterBridge(ctx, node.onNoAnswer),
  ];
}

function holdActions(ctx: RenderContext, node: HoldNode): DialplanAction[] {
  const hold = ctx.holdMusicStream ?? DEFAULT_HOLD_STREAM;
  return [
    { application: "answer" },
    ...(node.announce ? [{ application: "playback", data: audioToUri(node.announce, ctx) }] : []),
    // Schedule the exit first: the music stream never ends on its own.
    {
      application: "sched_transfer",
      data: `+${node.durationSec} ${nodeTarget(ctx, node.next)}`,
    },
    { application: "playback", data: hold },
    { application: "hangup" },
  ];
}

/** Record a message into a mailbox. Used by IVR voicemail nodes and by *98 / no-answer. */
export function recordVoicemailActions(options: {
  tenantId: string;
  mailbox: string;
  recordingsDir?: string;
  uploadScript?: string;
  greeting?: string;
  maxSeconds?: number;
}): DialplanAction[] {
  const recordingsDir = options.recordingsDir ?? DEFAULT_RECORDINGS_DIR;
  const script = options.uploadScript ?? DEFAULT_UPLOAD_SCRIPT;
  const greeting = options.greeting ?? BUILTIN_SOUND_URIS.chime;
  const maxSeconds = options.maxSeconds ?? 120;
  return [
    { application: "answer" },
    { application: "set", data: `vm_file=${recordingsDir}/vm_\${uuid}.wav` },
    { application: "playback", data: greeting },
    { application: "playback", data: BUILTIN_SOUND_URIS.beep },
    {
      application: "set",
      data: `record_post_process_exec_api=system:${script} \${vm_file} ${options.tenantId} \${uuid} ${options.mailbox}`,
    },
    { application: "record", data: `\${vm_file} ${maxSeconds} 200 4` },
    { application: "playback", data: BUILTIN_SOUND_URIS.chime },
    { application: "hangup" },
  ];
}

function voicemailActions(ctx: RenderContext, node: VoicemailNode): DialplanAction[] {
  return recordVoicemailActions({
    tenantId: ctx.tenantId,
    mailbox: node.mailbox,
    recordingsDir: ctx.recordingsDir,
    uploadScript: ctx.voicemailUploadScript,
    greeting: node.greeting ? audioToUri(node.greeting, ctx) : undefined,
    maxSeconds: node.maxSeconds,
  });
}

function hoursActions(ctx: RenderContext, node: HoursNode): DialplanAction[] {
  // The decision is made here, per call, so it always uses the current time and time zone.
  const target = isOpenAt(node, ctx.now) ? node.open : node.closed;
  return [transferToNode(ctx, target)];
}

function hangupActions(_ctx: RenderContext, node: HangupNode): DialplanAction[] {
  return [{ application: "hangup", data: node.cause }];
}

/** Dialplan actions that execute a single node. */
export function nodeActions(ctx: RenderContext, node: FlowNode): DialplanAction[] {
  switch (node.type) {
    case "menu":
      return menuActions(ctx, node);
    case "play":
      return playActions(ctx, node);
    case "transfer":
      return transferActions(ctx, node);
    case "ringGroup":
      return ringGroupActions(ctx, node);
    case "hold":
      return holdActions(ctx, node);
    case "voicemail":
      return voicemailActions(ctx, node);
    case "hours":
      return hoursActions(ctx, node);
    case "hangup":
      return hangupActions(ctx, node);
  }
}

/** XML for one IVR node, answering the destination `node~<version>~<id>`. */
export function renderNodeDocument(
  ctx: RenderContext,
  nodeId: string,
  destination: string,
): string | null {
  const node = ctx.flow.nodes[nodeId];
  if (!node) return null;
  return dialplanDocument({
    context: NODES_CONTEXT,
    extensionName: `ivr-${node.type}-${node.id}`,
    destination,
    actions: nodeActions(ctx, node),
  });
}

/**
 * XML for the entry of a flow when a business number is dialed. Besides running the entry node
 * it tags the channel with tenant and flow ids, which end up in the CDR.
 */
export function renderEntryDocument(
  ctx: RenderContext,
  options: { context: string; destination: string },
): string | null {
  const entry = ctx.flow.nodes[ctx.flow.entryNodeId];
  if (!entry) return null;
  return dialplanDocument({
    context: options.context,
    extensionName: `did-${options.destination}`,
    destination: options.destination,
    actions: [
      ...(ctx.prefixActions ?? []),
      { application: "set", data: `tenant_id=${ctx.tenantId}` },
      { application: "set", data: "pbx_direction=incoming" },
      { application: "set", data: `pbx_did=${options.destination}` },
      { application: "set", data: `ivr_flow_id=${ctx.flowId}` },
      { application: "set", data: `ivr_flow_version_id=${ctx.flowVersionId}` },
      ...nodeActions(ctx, entry),
    ],
  });
}

/** XML that rejects a call, for example when the dialed number does not exist. */
export function renderRejectDocument(options: {
  context: string;
  destination: string;
  code: 403 | 404 | 480 | 503;
}): string {
  return dialplanDocument({
    context: options.context,
    extensionName: `reject-${options.code}`,
    destination: options.destination,
    actions: [{ application: "respond", data: String(options.code) }],
  });
}

/** Bridge an outbound PSTN call through Kamailio. The edge authenticates to the vendor. */
export function renderOutboundDocument(options: {
  context: string;
  destination: string;
  e164: string;
  vendor: "us" | "intl";
  callerId: string;
  sipDomain: string;
  kamailioSipUri: string;
}): string {
  const leg = `sofia/internal/${options.e164}@${options.sipDomain};fs_path=${options.kamailioSipUri}`;
  return dialplanDocument({
    context: options.context,
    extensionName: `pstn-${options.vendor}`,
    destination: options.destination,
    actions: [
      { application: "set", data: `sip_h_X-Pbx-Vendor=${options.vendor}` },
      { application: "set", data: `effective_caller_id_number=${options.callerId}` },
      { application: "set", data: `origination_caller_id_number=${options.callerId}` },
      { application: "set", data: "hangup_after_bridge=true" },
      { application: "bridge", data: leg },
    ],
  });
}

/**
 * Resolves a digit pressed in a menu to the next node, or the menu's timeout target.
 * Returns the id of the node to run, or null to hang up.
 */
export function resolveMenuDigit(menu: MenuNode, digit: string): string | null {
  const match = menu.options.find((option) => option.digit === digit);
  if (match) return match.next;
  return menu.onTimeout ?? null;
}
