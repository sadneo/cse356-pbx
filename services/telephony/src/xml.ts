import type { CallFeatureSnapshot, ExtensionSnapshot } from "@pbx/contracts";
import { withinInterval } from "@pbx/contracts/api";

export const escapeXml = (value: string): string =>
  value.replace(
    /[<>&"']/g,
    (char) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[char]!,
  );
export const notFound =
  '<?xml version="1.0"?><document type="freeswitch/xml"><section name="result"><result status="not found"/></section></document>';
export function deniedDialplanXml(context: string) {
  return `<?xml version="1.0"?><document type="freeswitch/xml"><section name="dialplan"><context name="${escapeXml(context)}"><extension name="billing-denied"><condition><action application="set" data="pbx_outcome=blocked"/><action application="hangup" data="CALL_REJECTED"/></condition></extension></context></section></document>`;
}

export function directoryXml(extension: ExtensionSnapshot, realm: string): string {
  if (!extension.enabled) return notFound;
  return `<?xml version="1.0"?>
<document type="freeswitch/xml"><section name="directory"><domain name="${escapeXml(realm)}"><groups><group name="default"><users>
<user id="${escapeXml(extension.sipUsername)}"><params><param name="a1-hash" value="${extension.sipHa1}"/></params><variables>
<variable name="user_context" value="business_${extension.businessId}"/>
<variable name="pbx_business_id" value="${extension.businessId}"/>
<variable name="pbx_extension_id" value="${extension.id}"/>
<variable name="effective_caller_id_name" value="${escapeXml(extension.displayName)}"/>
<variable name="effective_caller_id_number" value="${escapeXml(extension.number)}"/>
</variables></user></users></group></groups></domain></section></document>`;
}

// FreeSWITCH reaches extensions back through Kamailio's loopback listener.
const kamailio = "127.0.0.1:5060";
// Bounds transfer chains such as ring groups whose no-answer numbers point at each other.
const maxHops = 20;
// Plays when a menu has no uploaded greeting.
const tone = "tone_stream://%(250,100,440,480);loops=2";
// Completed recordings and voicemail wait here for the spool uploader (see spool.ts). File names
// carry the upload metadata and must stay under Linux's 255-byte limit, so optional fields are
// left out.
export const spoolDir = "/var/spool/pbx";
const noAnswerSeconds = 20;
const maxMessageSeconds = 180;

// FreeSWITCH has no language configuration for `say`, so numbers play from the stock digit prompts.
const digit = (name: string) => `digits/${name}.wav`;
export const fileString = (files: string[]) => `file_string://${files.join("!")}`;
/** Each character of an extension number. */
export const spelled = (number: string) => [...number].map(digit);
/** Counts up to 100, as callie's prompts can say them. */
export function counted(count: number): string[] {
  if (count <= 20) return [digit(String(count))];
  if (count >= 100) return [digit("1"), digit("hundred")];
  const ones = count % 10;
  return [digit(String(count - ones)), ...(ones ? [digit(String(ones))] : [])];
}

export const divertReasons = ["always", "busy", "noanswer", "record"] as const;
export type DivertReason = (typeof divertReasons)[number];
export type MediaKind = "asset" | "mailbox" | "message";

/** Trusted call state from FreeSWITCH's dialplan request, already validated by the caller. */
export interface CallContext {
  businessId: string;
  /** `public` for calls Kamailio hands over, `business_<id>` after our own transfers. */
  context: string;
  /** The business's phone number an incoming call dialed, in E.164; null for internal calls. */
  did: string | null;
  /**
   * Dialed phone number (E.164, incoming calls only), extension number, `*98` (voicemail check),
   * `vm_<number>` (leave a message), `feature_<id>` (a ring group or menu), `ivr_<id>` (menu
   * replay), or `ivr_<id>_result` (digit handling).
   */
  destination: string;
  /**
   * Why the call reached an extension through FreeSWITCH: Kamailio's divert reason, `record` for
   * recorded calls, or the outcome of FreeSWITCH's own bridge. Null when it dialed a feature.
   */
  reason: DivertReason | null;
  /** Set once a call has been forwarded, so later extension legs never forward again. */
  forwarded: boolean;
  digit: string;
  tries: number;
  hops: number;
  /** Whether the business pays for call recording. Only read on the first step. */
  recording: boolean;
  /**
   * Caller number, at most 16 characters before percent-encoding, which makes it inert in
   * FreeSWITCH data and file names.
   */
  caller: string;
  now: Date;
  /** URL that FreeSWITCH can play for stored audio. */
  media: (kind: MediaKind, id: string) => string;
}

export type DialTarget =
  | {
      extension: Pick<
        ExtensionSnapshot,
        "number" | "forwardAlways" | "forwardBusy" | "forwardNoAnswer"
      >;
    }
  | { feature: { id: string; config: CallFeatureSnapshot["config"] } }
  | { mailbox: { id: string; number: string; greeting: boolean } }
  | { voicemail: { mailboxId: string; httapiUrl: string } }
  /** A number route's destination. */
  | { routed: string }
  /** An incoming call from a caller on the business's blocklist. */
  | { blocked: true };

const action = (application: string, data?: string) =>
  `<action application="${application}"${data === undefined ? "" : ` data="${escapeXml(data)}"`}/>`;
const query = (fields: Record<string, string>) =>
  Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .join("&");

export function dialplanXml(call: CallContext, target: DialTarget | undefined): string {
  const actions = target && route(call, target);
  if (!actions) return notFound;
  return `<?xml version="1.0"?>
<document type="freeswitch/xml"><section name="dialplan"><context name="${escapeXml(call.context)}"><extension name="pbx"><condition field="destination_number" expression="^${escapeXml(call.destination.replace(/[*+]/g, "\\$&"))}$">
${[...(call.context === "public" ? firstStep(call) : []), action("set", `pbx_hops=${call.hops + 1}`), ...actions].join("\n")}
</condition></extension></context></section></document>`;
}

// Accounting variables follow the CDR contract in cdr.ts; exported ones reach bridged legs.
function firstStep(call: CallContext): string[] {
  const iso = call.now.toISOString();
  return [
    action("export", `pbx_business_id=${call.businessId}`),
    action("export", "pbx_session_id=${uuid}"),
    action("export", `pbx_direction=${call.did ? "incoming" : "internal"}`),
    ...(call.did ? [action("export", `pbx_did=${call.did}`)] : []),
    action("export", "pbx_caller=${caller_id_number}"),
    action("set", `pbx_callee=${call.destination}`),
    action("set", "record_sample_rate=8000"),
    ...(call.recording
      ? [
          action("set", "RECORD_STEREO=false"),
          // Starting on answer keeps ringback out and sends no early media.
          action(
            "set",
            `execute_on_answer=record_session ${spoolDir}/recordings/${query({
              businessId: call.businessId,
              sessionId: "${pbx_session_id}",
              producerRecordingId: "${uuid}",
              startedAt: iso,
            })}.wav`,
          ),
        ]
      : []),
  ];
}

function route(call: CallContext, target: DialTarget): string[] {
  if (call.hops >= maxHops) return [action("hangup", "EXCHANGE_ROUTING_ERROR")];
  const business = `XML business_${call.businessId}`;
  // Destinations are extension numbers, voicemail boxes (vm:<number>), or feature ids.
  const transfer = (destination: string | null, cause: string) =>
    destination
      ? action(
          "transfer",
          `${
            /^\d+$/.test(destination)
              ? destination
              : destination.startsWith("vm:")
                ? `vm_${destination.slice(3)}`
                : `feature_${destination}`
          } ${business}`,
        )
      : action("hangup", cause);
  const legs = (
    members: { number: string; seconds?: number }[],
    separator: "," | "|",
    forwarded: boolean,
  ) =>
    `{sip_h_X-PBX-Business=${call.businessId}${forwarded ? ",sip_h_X-PBX-Forwarded=1" : ""}}` +
    members
      .map(
        ({ number, seconds }) =>
          `${seconds ? `[leg_timeout=${seconds}]` : ""}sofia/internal/${number}@${kamailio}`,
      )
      .join(separator);

  if ("blocked" in target)
    return [action("set", "pbx_outcome=blocked"), action("hangup", "CALL_REJECTED")];
  if ("routed" in target) return [transfer(target.routed, "CALL_REJECTED")];

  if ("voicemail" in target) {
    return [
      action("answer"),
      action("sleep", "500"),
      action(
        "httapi",
        `{url=${target.voicemail.httapiUrl},pbx_business_id=${call.businessId},pbx_mailbox_id=${target.voicemail.mailboxId}}`,
      ),
      action("hangup", "NORMAL_CLEARING"),
    ];
  }

  if ("mailbox" in target) {
    const { id, number, greeting } = target.mailbox;
    return [
      action("answer"),
      action("sleep", "500"),
      ...(greeting
        ? [action("playback", call.media("mailbox", id))]
        : [
            action(
              "playback",
              fileString([
                "voicemail/vm-person.wav",
                ...spelled(number),
                "voicemail/vm-not_available.wav",
              ]),
            ),
          ]),
      action("playback", "voicemail/vm-record_message.wav"),
      action("playback", "tone_stream://%(500,0,800)"),
      action("set", "playback_terminators=#"),
      action("set", "record_min_sec=1"),
      action(
        "record",
        `${spoolDir}/voicemail-messages/${query({
          businessId: call.businessId,
          mailboxId: id,
          producerMessageId: "${uuid}",
          caller: call.caller || "unknown",
          receivedAt: call.now.toISOString(),
        })}.wav ${maxMessageSeconds} 200 3`,
      ),
      action("playback", "voicemail/vm-goodbye.wav"),
      action("hangup", "NORMAL_CLEARING"),
    ];
  }

  if ("extension" in target) {
    const extension = target.extension;
    if (call.reason === "record") {
      // FreeSWITCH stays in the media path, so it also handles busy and no-answer itself.
      return [
        action("set", "continue_on_fail=true"),
        action("set", "hangup_after_bridge=true"),
        action("set", `call_timeout=${noAnswerSeconds}`),
        action("bridge", legs([{ number: extension.number }], ",", true)),
        action("set", "pbx_divert=${originate_disposition}"),
        action("transfer", `${extension.number} ${business}`),
      ];
    }
    if (call.reason) {
      const forward = {
        always: extension.forwardAlways,
        busy: extension.forwardBusy,
        noanswer: extension.forwardNoAnswer,
      }[call.reason];
      // Forwarding chains end in the last extension's voicemail.
      return [
        action("set", "pbx_forwarded=true"),
        action("unset", "pbx_divert"),
        transfer((!call.forwarded && forward) || `vm:${extension.number}`, "NORMAL_CLEARING"),
      ];
    }
    return [
      action("set", "hangup_after_bridge=true"),
      action("bridge", legs([{ number: extension.number }], ",", call.forwarded)),
    ];
  }

  const config = target.feature.config;
  if (config.kind === "ring_group") {
    return [
      action("set", "hangup_after_bridge=true"),
      action("set", "continue_on_fail=true"),
      action("set", "ignore_early_media=true"),
      action("bridge", legs(config.members, config.strategy === "simultaneous" ? "," : "|", true)),
      transfer(config.noAnswerDestination, "NO_ANSWER"),
    ];
  }

  if (config.kind === "business_hours")
    return [
      transfer(
        isOpen(config, call.now) ? config.openDestination : config.closedDestination,
        "NORMAL_CLEARING",
      ),
    ];

  const menu = `ivr_${target.feature.id}`;
  if (call.destination === `${menu}_result`) {
    const entry = Object.hasOwn(config.entries, call.digit)
      ? config.entries[call.digit]
      : undefined;
    if (entry) return [transfer(entry, "NORMAL_CLEARING")];
    if (call.tries < config.repeats)
      return [
        action("set", `pbx_ivr_tries=${call.tries + 1}`),
        action("transfer", `${menu} ${business}`),
      ];
    return [
      transfer(
        call.digit ? config.invalidDestination : config.timeoutDestination,
        "NORMAL_CLEARING",
      ),
    ];
  }
  const greeting = config.greetingAssetId ? call.media("asset", config.greetingAssetId) : tone;
  return [
    action("answer"),
    // Entering by number or id starts a fresh menu; replays keep the count set by the result step.
    ...(call.destination === menu ? [] : [action("set", "pbx_ivr_tries=0")]),
    action("unset", "pbx_digit"),
    action(
      "play_and_get_digits",
      `1 1 1 ${config.timeoutSeconds * 1000} none ${greeting} silence_stream://250 pbx_digit [0-9*#]`,
    ),
    action("transfer", `${menu}_result ${business}`),
  ];
}

const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** Whether a schedule is open at an instant, by the wall clock in its time zone. */
export function isOpen(
  schedule: Pick<
    Extract<CallFeatureSnapshot["config"], { kind: "business_hours" }>,
    "intervals" | "timezone"
  >,
  at: Date,
): boolean {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: schedule.timezone,
      weekday: "short",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  const minute =
    weekdays.indexOf(parts.weekday ?? "") * 1440 + Number(parts.hour) * 60 + Number(parts.minute);
  return schedule.intervals.some((interval) => withinInterval(interval, minute));
}
