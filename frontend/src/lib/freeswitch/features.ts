import type { PstnVendor } from "@pbx/db";
import {
  type DialplanAction,
  dialplanDocument,
  dialplanDocumentSet,
  recordVoicemailActions,
} from "@pbx/ivr";

export const PUBLIC_CONTEXT = "public";

const BUSY_CAUSES = "^(USER_BUSY|CALL_REJECTED)$";
const NO_ANSWER_CAUSES =
  "^(NO_ANSWER|NO_USER_RESPONSE|USER_NOT_REGISTERED|SUBSCRIBER_ABSENT|UNALLOCATED_NUMBER|NORMAL_TEMPORARY_FAILURE|ALLOTTED_TIMEOUT)$";

export interface ExtensionFeature {
  id: string;
  number: string;
  sipUsername: string;
  voicemailEnabled: boolean;
  enabled: boolean;
  forwardMode: "none" | "always" | "busy" | "no_answer";
  forwardTargetKind: "extension" | "external" | null;
  forwardTarget: string | null;
  /** REGISTER user of the forward extension, when `forwardTargetKind` is `extension`. */
  forwardSipUser: string | null;
  ringNumbers: string[];
}

export interface FeatureSettings {
  kamailioSipUri: string;
  recordingsDir: string;
  voicemailUploadScript: string;
  recordingUploadScript: string;
  voicemailAudioUrl: (id: string) => string;
}

export type FeatureHop =
  | { kind: "star98" }
  | { kind: "unity-main" }
  | { kind: "unity-menu"; digit: string }
  | { kind: "unity-saved-prompt" }
  | { kind: "unity-saved-digit"; digit: string }
  | { kind: "unity-new" }
  | { kind: "unity-play"; messageId: string; phase: "during" | "after" }
  | {
      kind: "unity-digit";
      messageId: string;
      folder: "new" | "saved";
      digit: string;
      phase: "during" | "after";
    }
  | { kind: "fail"; number: string }
  | { kind: "vm"; number: string };

const UUID = "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";

/** Parses *98 / Unity / fail / voicemail hops out of a FreeSWITCH destination. */
export function parseFeatureDestination(destination: string): FeatureHop | null {
  if (destination === "*98") return { kind: "star98" };
  if (destination === "unity") return { kind: "unity-main" };
  if (destination === "unity~saved") return { kind: "unity-saved-prompt" };
  if (destination === "unity~new") return { kind: "unity-new" };
  const menu = /^unity~m~(.*)$/.exec(destination);
  if (menu) return { kind: "unity-menu", digit: menu[1] ?? "" };
  const saved = /^unity~s~(.*)$/.exec(destination);
  if (saved) return { kind: "unity-saved-digit", digit: saved[1] ?? "" };
  const play = new RegExp(`^unity~play~${UUID}~(during|after)$`, "i").exec(destination);
  if (play?.[1] && play[2]) {
    return {
      kind: "unity-play",
      messageId: play[1].toLowerCase(),
      phase: play[2] as "during" | "after",
    };
  }
  const digit = new RegExp(`^unity~d~${UUID}~(new|saved)~([^~]*)~(during|after)$`, "i").exec(
    destination,
  );
  if (digit?.[1] && digit[2] && digit[4]) {
    return {
      kind: "unity-digit",
      messageId: digit[1].toLowerCase(),
      folder: digit[2] as "new" | "saved",
      digit: digit[3] ?? "",
      phase: digit[4] as "during" | "after",
    };
  }
  const fail = /^fail~([0-9]{2,6})$/.exec(destination);
  if (fail?.[1]) return { kind: "fail", number: fail[1] };
  const vm = /^vm~([0-9]{2,6})$/.exec(destination);
  if (vm?.[1]) return { kind: "vm", number: vm[1] };
  return null;
}

export function sipLeg(sipDomain: string, kamailioSipUri: string, user: string): string {
  return `sofia/internal/${user}@${sipDomain};fs_path=${kamailioSipUri}`;
}

export function pstnBridgeLeg(
  sipDomain: string,
  kamailioSipUri: string,
  e164: string,
  vendor: PstnVendor,
  callerId: string | null,
): string {
  const vars = [`sip_h_X-Pbx-Vendor=${vendor}`];
  if (callerId) vars.push(`origination_caller_id_number=${callerId}`);
  return `[${vars.join(",")}]${sipLeg(sipDomain, kamailioSipUri, e164)}`;
}

export function recordingPrefix(tenantId: string, settings: FeatureSettings): DialplanAction[] {
  return [
    { application: "set", data: "RECORD_STEREO=false" },
    { application: "set", data: "recording_follow_transfer=true" },
    { application: "set", data: `record_file=${settings.recordingsDir}/rec_\${uuid}.wav` },
    { application: "set", data: "execute_on_answer=record_session:${record_file}" },
    {
      application: "set",
      data: `api_hangup_hook=system:${settings.recordingUploadScript} \${record_file} ${tenantId} \${uuid}`,
    },
  ];
}

export function rejectBlocked(destination: string, tenantId: string): string {
  return dialplanDocument({
    context: PUBLIC_CONTEXT,
    extensionName: "blocked",
    destination,
    actions: [
      { application: "set", data: `tenant_id=${tenantId}` },
      { application: "set", data: "pbx_outcome=blocked" },
      { application: "respond", data: "603" },
    ],
  });
}

function ringSettings(timeoutSec: number): DialplanAction[] {
  return [
    { application: "set", data: "hangup_after_bridge=true" },
    { application: "set", data: "continue_on_fail=true" },
    { application: "set", data: `call_timeout=${timeoutSec}` },
    { application: "set", data: "ignore_early_media=true" },
    { application: "set", data: "ringback=${us-ring}" },
  ];
}

function deviceLegs(
  extension: ExtensionFeature,
  sipDomain: string,
  kamailioSipUri: string,
  callerId: string | null,
  vendorFor: (e164: string) => PstnVendor,
): string {
  const legs = [
    sipLeg(sipDomain, kamailioSipUri, extension.sipUsername),
    ...extension.ringNumbers.map((number) =>
      pstnBridgeLeg(sipDomain, kamailioSipUri, number, vendorFor(number), callerId),
    ),
  ];
  return legs.join(",");
}

function forwardBridge(
  extension: ExtensionFeature,
  sipDomain: string,
  kamailioSipUri: string,
  callerId: string | null,
  vendorFor: (e164: string) => PstnVendor,
): DialplanAction[] {
  const kind = extension.forwardTargetKind;
  const target = extension.forwardTarget;
  if (!kind || !target) return [];
  if (kind === "extension") {
    const user = extension.forwardSipUser ?? target;
    return [{ application: "bridge", data: sipLeg(sipDomain, kamailioSipUri, user) }];
  }
  return [
    { application: "set", data: `pbx_bill_number=${target}` },
    {
      application: "bridge",
      data: pstnBridgeLeg(sipDomain, kamailioSipUri, target, vendorFor(target), callerId),
    },
  ];
}

export function renderExtensionRing(options: {
  destination: string;
  tenantId: string;
  sipDomain: string;
  extension: ExtensionFeature;
  callerId: string | null;
  vendorFor: (e164: string) => PstnVendor;
  kamailioSipUri: string;
  prefix: DialplanAction[];
}): string {
  const { extension, sipDomain, kamailioSipUri } = options;
  if (!extension.enabled) {
    return dialplanDocument({
      context: PUBLIC_CONTEXT,
      extensionName: `ext-disabled-${extension.number}`,
      destination: options.destination,
      actions: [...options.prefix, { application: "respond", data: "480" }],
    });
  }

  const afterFail = {
    application: "transfer",
    data: `fail~${extension.number} XML ${PUBLIC_CONTEXT}`,
  };
  const always =
    extension.forwardMode === "always"
      ? forwardBridge(extension, sipDomain, kamailioSipUri, options.callerId, options.vendorFor)
      : [];

  if (always.length > 0) {
    return dialplanDocument({
      context: PUBLIC_CONTEXT,
      extensionName: `ext-fwd-${extension.number}`,
      destination: options.destination,
      actions: [
        ...options.prefix,
        { application: "set", data: `tenant_id=${options.tenantId}` },
        { application: "set", data: `extension_number=${extension.number}` },
        { application: "set", data: "pbx_direction=internal" },
        ...(extension.forwardTargetKind === "external" && extension.forwardTarget
          ? [{ application: "set", data: `pbx_bill_number=${extension.forwardTarget}` }]
          : []),
        ...ringSettings(25),
        ...always,
        afterFail,
      ],
    });
  }

  return dialplanDocument({
    context: PUBLIC_CONTEXT,
    extensionName: `ext-${extension.number}`,
    destination: options.destination,
    actions: [
      ...options.prefix,
      { application: "set", data: `tenant_id=${options.tenantId}` },
      { application: "set", data: `extension_number=${extension.number}` },
      { application: "set", data: "pbx_direction=internal" },
      ...ringSettings(25),
      {
        application: "bridge",
        data: deviceLegs(extension, sipDomain, kamailioSipUri, options.callerId, options.vendorFor),
      },
      afterFail,
    ],
  });
}

export function renderExtensionFail(options: {
  destination: string;
  tenantId: string;
  sipDomain: string;
  extension: ExtensionFeature;
  callerId: string | null;
  vendorFor: (e164: string) => PstnVendor;
  kamailioSipUri: string;
}): string {
  const { extension } = options;
  const vm = extension.voicemailEnabled
    ? [{ application: "transfer", data: `vm~${extension.number} XML ${PUBLIC_CONTEXT}` }]
    : [{ application: "respond", data: "480" }];

  const fwd = forwardBridge(
    extension,
    options.sipDomain,
    options.kamailioSipUri,
    options.callerId,
    options.vendorFor,
  );
  const parts: Parameters<typeof dialplanDocumentSet>[1] = [];

  if (extension.forwardMode === "busy" && fwd.length > 0) {
    parts.push({
      context: PUBLIC_CONTEXT,
      extensionName: `fail-busy-${extension.number}`,
      destination: options.destination,
      extraCondition: { field: "originate_disposition", expression: BUSY_CAUSES },
      actions: [...ringSettings(25), ...fwd, ...vm],
    });
  }
  if (extension.forwardMode === "no_answer" && fwd.length > 0) {
    parts.push({
      context: PUBLIC_CONTEXT,
      extensionName: `fail-na-${extension.number}`,
      destination: options.destination,
      extraCondition: { field: "originate_disposition", expression: NO_ANSWER_CAUSES },
      actions: [...ringSettings(25), ...fwd, ...vm],
    });
  }
  parts.push({
    context: PUBLIC_CONTEXT,
    extensionName: `fail-vm-${extension.number}`,
    destination: options.destination,
    actions: vm,
  });
  return dialplanDocumentSet(PUBLIC_CONTEXT, parts);
}

export function renderMailbox(options: {
  destination: string;
  tenantId: string;
  mailbox: string;
  recordingsDir: string;
  voicemailUploadScript: string;
  prefix: DialplanAction[];
}): string {
  return dialplanDocument({
    context: PUBLIC_CONTEXT,
    extensionName: `vm-${options.mailbox}`,
    destination: options.destination,
    actions: [
      ...options.prefix,
      { application: "set", data: `tenant_id=${options.tenantId}` },
      ...recordVoicemailActions({
        tenantId: options.tenantId,
        mailbox: options.mailbox,
        recordingsDir: options.recordingsDir,
        uploadScript: options.voicemailUploadScript,
      }),
    ],
  });
}

export function renderUnityMain(options: {
  destination: string;
  tenantId: string;
  mailbox: string;
  newCount: number;
  prefix: DialplanAction[];
}): string {
  return dialplanDocument({
    context: PUBLIC_CONTEXT,
    extensionName: "unity-main",
    destination: options.destination,
    actions: [
      ...options.prefix,
      { application: "answer" },
      { application: "set", data: `tenant_id=${options.tenantId}` },
      { application: "set", data: `unity_mailbox=${options.mailbox}` },
      {
        application: "say",
        data: `en number pronounced ${options.newCount}`,
      },
      {
        application: "play_and_get_digits",
        data: "1 1 3 5000 none tone_stream://%(200,0,880) silence_stream://250 unity_digit ^[13]$",
      },
      {
        application: "transfer",
        data: `unity~m~\${unity_digit} XML ${PUBLIC_CONTEXT}`,
      },
    ],
  });
}

export function unityMenuTarget(digit: string): string {
  if (digit === "1") return `unity~new XML ${PUBLIC_CONTEXT}`;
  if (digit === "3") return `unity~saved XML ${PUBLIC_CONTEXT}`;
  return `unity XML ${PUBLIC_CONTEXT}`;
}

export function renderUnitySavedPrompt(destination: string): string {
  return dialplanDocument({
    context: PUBLIC_CONTEXT,
    extensionName: "unity-saved-prompt",
    destination,
    actions: [
      {
        application: "play_and_get_digits",
        data: "1 1 3 5000 none tone_stream://%(150,0,660) silence_stream://250 unity_digit ^1$",
      },
      {
        application: "transfer",
        data: `unity~s~\${unity_digit} XML ${PUBLIC_CONTEXT}`,
      },
    ],
  });
}

export function renderUnityPlay(options: {
  destination: string;
  messageId: string;
  audioUrl: string;
  phase: "during" | "after";
  folder: "new" | "saved";
}): string {
  const next = `unity~d~${options.messageId}~${options.folder}~\${unity_digit}~${options.phase}`;
  const prompt = options.phase === "during" ? options.audioUrl : "tone_stream://%(200,0,440)";
  const digits =
    options.phase === "during"
      ? `1 2 1 500 none ${prompt} silence_stream://250 unity_digit ^(1|2|3|##)$ 800`
      : `1 1 1 5000 none ${prompt} silence_stream://250 unity_digit ^[123#]$`;
  return dialplanDocument({
    context: PUBLIC_CONTEXT,
    extensionName: `unity-play-${options.phase}`,
    destination: options.destination,
    actions: [
      { application: "play_and_get_digits", data: digits },
      { application: "transfer", data: `${next} XML ${PUBLIC_CONTEXT}` },
    ],
  });
}

export function renderUnityEmpty(destination: string): string {
  return dialplanDocument({
    context: PUBLIC_CONTEXT,
    extensionName: "unity-empty",
    destination,
    actions: [
      { application: "playback", data: "tone_stream://%(300,100,440);%(300,0,440)" },
      { application: "transfer", data: `unity XML ${PUBLIC_CONTEXT}` },
    ],
  });
}

export function renderSimpleTransfer(destination: string, target: string): string {
  return dialplanDocument({
    context: PUBLIC_CONTEXT,
    extensionName: "unity-next",
    destination,
    actions: [{ application: "transfer", data: target }],
  });
}

export function renderOutboundWithPrefix(options: {
  context: string;
  destination: string;
  e164: string;
  vendor: PstnVendor;
  callerId: string;
  sipDomain: string;
  kamailioSipUri: string;
  prefix: DialplanAction[];
  tenantId: string;
}): string {
  return dialplanDocument({
    context: options.context,
    extensionName: `pstn-${options.vendor}`,
    destination: options.destination,
    actions: [
      ...options.prefix,
      { application: "set", data: `tenant_id=${options.tenantId}` },
      { application: "set", data: "pbx_direction=outgoing" },
      { application: "set", data: `pbx_vendor=${options.vendor}` },
      { application: "set", data: `pbx_bill_number=${options.e164}` },
      { application: "set", data: `sip_h_X-Pbx-Vendor=${options.vendor}` },
      { application: "set", data: `effective_caller_id_number=${options.callerId}` },
      { application: "set", data: `origination_caller_id_number=${options.callerId}` },
      { application: "set", data: "hangup_after_bridge=true" },
      {
        application: "bridge",
        data: `sofia/internal/${options.e164}@${options.sipDomain};fs_path=${options.kamailioSipUri}`,
      },
    ],
  });
}
