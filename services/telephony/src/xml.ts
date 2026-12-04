import type { CallFeatureSnapshot, ExtensionSnapshot } from "@pbx/contracts";
import { create } from "xmlbuilder2";
import { dialedE164 } from "./policy.ts";

/** Element tree in xmlbuilder2's object form: `@name` keys are attributes, arrays repeat. */
export type XmlNode = Record<string, unknown>;
// FreeSWITCH's preprocessor skips the whole line holding the XML declaration, so the document
// starts on the next line.
export const renderXml = (root: XmlNode) =>
  `<?xml version="1.0"?>\n${create(root).end({ headless: true })}`;

const freeswitchXml = (section: XmlNode) =>
  renderXml({ document: { "@type": "freeswitch/xml", section } });
export const notFound = freeswitchXml({ "@name": "result", result: { "@status": "not found" } });

/** One dialplan application call. */
export interface Action {
  application: string;
  data?: string;
}
const action = (application: string, data?: string): Action =>
  data === undefined ? { application } : { application, data };

const dialplanDocument = (context: string, name: string, condition: XmlNode, list: Action[]) =>
  freeswitchXml({
    "@name": "dialplan",
    context: {
      "@name": context,
      extension: {
        "@name": name,
        condition: {
          ...condition,
          action: list.map(({ application, data }) => ({
            "@application": application,
            ...(data === undefined ? {} : { "@data": data }),
          })),
        },
      },
    },
  });

const blocked = [action("set", "pbx_outcome=blocked"), action("hangup", "CALL_REJECTED")];
export const deniedDialplanXml = (context: string) =>
  dialplanDocument(context, "billing-denied", {}, blocked);

export function directoryXml(
  extension: Omit<ExtensionSnapshot, "simultaneousNumbers" | "deleted">,
  realm: string,
): string {
  if (!extension.enabled) return notFound;
  const variables = {
    user_context: `business_${extension.businessId}`,
    pbx_business_id: extension.businessId,
    pbx_extension_id: extension.id,
    effective_caller_id_name: extension.displayName,
    effective_caller_id_number: extension.number,
  };
  return freeswitchXml({
    "@name": "directory",
    domain: {
      "@name": realm,
      groups: {
        group: {
          "@name": "default",
          users: {
            user: {
              "@id": extension.sipUsername,
              params: { param: { "@name": "a1-hash", "@value": extension.sipHa1 } },
              variables: {
                variable: Object.entries(variables).map(([name, value]) => ({
                  "@name": name,
                  "@value": value,
                })),
              },
            },
          },
        },
      },
    },
  });
}

// FreeSWITCH places extension legs through Kamailio; both values are FreeSWITCH globals (vars.xml).
const kamailio = "${pbx_kamailio}";
// Bounds transfer chains such as ring groups whose no-answer numbers point at each other.
const maxHops = 20;
// Plays when a menu has no uploaded greeting.
const tone = "tone_stream://%(250,100,440,480);loops=2";
// Completed recordings and voicemail wait here for the spool uploader (see spool.ts). File names
// carry the upload metadata and must stay under Linux's 255-byte limit, so optional fields are
// left out.
export const spoolDir = "/var/spool/pbx";
const noAnswerSeconds = 20;
// Ends calls whose BYE was lost while media still flows (see media_timeout in vars.xml).
const maxCallSeconds = 6 * 60 * 60;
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

type Schedule = Extract<CallFeatureSnapshot["config"], { kind: "schedule" }>;

/** Whether `now`, read on the business's local clock, falls in one of the open intervals. */
export function isOpen(hours: Schedule["hours"], now: Date, timeZone: string): boolean {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );
  const day = String(parts.weekday).toLowerCase();
  const time = `${parts.hour}:${parts.minute}`;
  return hours.some(
    (interval) => interval.day === day && interval.open <= time && time < interval.close,
  );
}

/** `bridge`: FreeSWITCH bridges the call itself, to record it or to ring external numbers too. */
type RingGroup = Extract<CallFeatureSnapshot["config"], { kind: "ring_group" }>;

/** Members and their ring times, cut so the whole group rings for at most `timeout` seconds. */
export function ringing(
  members: RingGroup["members"],
  strategy: RingGroup["strategy"],
  timeout: number | null,
): RingGroup["members"] {
  if (!timeout) return members;
  if (strategy === "simultaneous")
    return members.map((member) => ({ ...member, seconds: Math.min(member.seconds, timeout) }));
  const result: RingGroup["members"] = [];
  let left = timeout;
  for (const member of members) {
    if (left <= 0) break;
    result.push({ ...member, seconds: Math.min(member.seconds, left) });
    left -= member.seconds;
  }
  return result;
}

export const divertReasons = ["always", "busy", "noanswer", "bridge"] as const;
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
   * Dialed phone number (E.164 for incoming calls; an external number as dialed otherwise),
   * extension number, `*98` (voicemail check), `vm_<number>` (leave a message),
   * `feature_<id>` (a ring group or menu), `ivr_<id>` (menu replay), or `ivr_<id>_result` (digit
   * handling).
   */
  destination: string;
  /**
   * Why the call reached an extension through FreeSWITCH: Kamailio's divert reason, or the outcome
   * of FreeSWITCH's own bridge. Null when it dialed a feature.
   */
  reason: DivertReason | null;
  /** Set once a call has been forwarded, so later extension legs never forward again. */
  forwarded: boolean;
  digit: string;
  tries: number;
  hops: number;
  /** Whether the business pays for call recording. Only read on the first step. */
  recording: boolean;
  /** The business's IANA time zone, for business hours. */
  timezone: string;
  /**
   * Caller number, at most 16 characters before percent-encoding, which makes it inert in
   * FreeSWITCH data and file names.
   */
  caller: string;
  /** An external caller's number in E.164, or null when it cannot be normalized. */
  callerE164: string | null;
  /** The authenticated calling extension, on the call's first step. */
  extension: { id: string; number: string } | null;
  now: Date;
  /** URL that FreeSWITCH can play for stored audio. */
  media: (kind: MediaKind, id: string) => string;
}

export type DialTarget =
  | {
      extension: Pick<
        ExtensionSnapshot,
        | "id"
        | "number"
        | "forwardAlways"
        | "forwardBusy"
        | "forwardNoAnswer"
        | "simultaneousNumbers"
      >;
    }
  /** An external phone number in E.164. */
  | { external: string }
  /** `extensionIds` maps a ring group's member numbers to their enabled extensions. */
  | {
      feature: { id: string; config: CallFeatureSnapshot["config"] };
      extensionIds?: Record<string, string>;
    }
  | { mailbox: { id: string; number: string; greeting: boolean } }
  | { voicemail: { mailboxId: string; httapiUrl: string } }
  /** A number route's destination. */
  | { routed: string }
  /** An incoming caller on the business's blocklist. */
  | { blocked: true };

const query = (fields: Record<string, string>) =>
  Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .join("&");

export function dialplanXml(call: CallContext, target: DialTarget | undefined): string {
  const actions = target && route(call, target);
  if (!actions) return notFound;
  const extensionId =
    target &&
    ("extension" in target
      ? target.extension.id
      : "mailbox" in target
        ? target.mailbox.id
        : undefined);
  return dialplanDocument(
    call.context,
    "pbx",
    {
      "@field": "destination_number",
      "@expression": `^${call.destination.replace(/[*+]/g, "\\$&")}$`,
    },
    [
      ...(call.context === "public"
        ? firstStep(call, target !== undefined && "external" in target)
        : []),
      action("set", `pbx_hops=${call.hops + 1}`),
      // Each extension or voicemail hop is appended, so the call record names every destination.
      ...(extensionId
        ? [action("set", `pbx_target_extension_ids=\${pbx_target_extension_ids}:${extensionId}`)]
        : []),
      ...actions,
    ],
  );
}

// Accounting variables follow the CDR contract in cdr.ts; exported ones reach bridged legs.
function firstStep(call: CallContext, external: boolean): Action[] {
  const iso = call.now.toISOString();
  return [
    action("export", `pbx_business_id=${call.businessId}`),
    action("export", "pbx_session_id=${uuid}"),
    action("export", `pbx_direction=${call.did ? "incoming" : external ? "outgoing" : "internal"}`),
    ...(call.did ? [action("export", `pbx_did=${call.did}`)] : []),
    ...(call.extension
      ? [
          action("export", `pbx_extension_id=${call.extension.id}`),
          action("export", `pbx_caller=${call.extension.number}`),
        ]
      : [
          action(
            "export",
            call.callerE164 ? `pbx_caller=${call.callerE164}` : "pbx_caller=${caller_id_number}",
          ),
        ]),
    // A REFER transfers the other party into the business's dialplan.
    action("export", `force_transfer_context=business_${call.businessId}`),
    action("set", `pbx_callee=${call.destination}`),
    action("sched_hangup", `+${maxCallSeconds} ALLOTTED_TIMEOUT`),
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

function route(call: CallContext, target: DialTarget): Action[] {
  if (call.hops >= maxHops) return [action("hangup", "EXCHANGE_ROUTING_ERROR")];
  const business = `XML business_${call.businessId}`;
  // Destinations are extension numbers, voicemail boxes (vm:<number>), external numbers, or
  // feature ids.
  const transfer = (destination: string | null, cause: string) =>
    destination
      ? action(
          "transfer",
          `${
            /^\+?\d+$/.test(destination)
              ? destination
              : destination.startsWith("vm:")
                ? `vm_${destination.slice(3)}`
                : `feature_${destination}`
          } ${business}`,
        )
      : action("hangup", cause);
  const legs = (
    members: { number: string; seconds?: number; extensionId?: string | undefined }[],
    separator: "," | "|",
  ) =>
    // Kamailio files PSTN legs under the session and the calling extension, and never forwards
    // or diverts these legs: FreeSWITCH handles their busy and no-answer outcomes itself.
    "{sip_h_X-PBX-Trunk=${pbx_trunk_token}," +
    `sip_h_X-PBX-Business=${call.businessId},sip_h_X-PBX-Session=\${pbx_session_id}${
      call.extension ? `,sip_h_X-PBX-Extension=${call.extension.id}` : ""
    },sip_h_X-PBX-Forwarded=1}` +
    members
      .map(({ number, seconds, extensionId }) => {
        // Each leg's call record names whom it rang, and an extension that answers is also
        // named on the calling leg, so an incoming call's record shows who took it (see
        // parseFreeSwitchCdr). FreeSWITCH expands \${uuid} as the calling leg before bridging.
        const vars = [
          ...(seconds ? [`leg_timeout=${seconds}`] : []),
          `pbx_callee=${/^\d{1,8}$/.test(number) ? number : (dialedE164(number) ?? number)}`,
          ...(extensionId
            ? [
                `pbx_leg_extension_id=${extensionId}`,
                `api_on_answer=uuid_setvar \${uuid} pbx_answered_extension_id ${extensionId}`,
              ]
            : []),
        ];
        return `[${vars.join(",")}]sofia/internal/${number}@${kamailio}`;
      })
      .join(separator);

  if ("routed" in target) return [transfer(target.routed, "CALL_REJECTED")];
  // Kamailio routes the leg to a vendor and applies the business's billing checks.
  if ("external" in target)
    return [
      ...(call.extension
        ? [action("set", `effective_caller_id_number=${call.extension.number}`)]
        : []),
      action("set", "hangup_after_bridge=true"),
      action("bridge", legs([{ number: target.external }], ",")),
    ];
  if ("blocked" in target) return blocked;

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
    // Forwarded legs ring even with forward-always set, as Kamailio does for direct calls.
    const reason = call.reason ?? (!call.forwarded && extension.forwardAlways ? "always" : null);
    if (!reason || reason === "bridge") {
      // FreeSWITCH rings the devices and external numbers together and handles busy and
      // no-answer itself, so the call keeps its channel and session through any forward. Its
      // legs tell Kamailio not to divert them.
      const members = [
        { number: extension.number, extensionId: extension.id },
        ...extension.simultaneousNumbers.map((number) => ({ number })),
      ];
      return [
        action("set", "continue_on_fail=true"),
        action("set", "hangup_after_bridge=true"),
        action("set", `call_timeout=${noAnswerSeconds}`),
        action("bridge", legs(members, ",")),
        action("set", "pbx_divert=${originate_disposition}"),
        action("transfer", `${extension.number} ${business}`),
      ];
    }
    const forward = {
      always: extension.forwardAlways,
      busy: extension.forwardBusy,
      noanswer: extension.forwardNoAnswer,
    }[reason];
    // Forwarding chains end in the last extension's voicemail.
    return [
      action("set", "pbx_forwarded=true"),
      action("unset", "pbx_divert"),
      transfer((!call.forwarded && forward) || `vm:${extension.number}`, "NORMAL_CLEARING"),
    ];
  }

  const config = target.feature.config;
  if (config.kind === "ring_group") {
    const members = ringing(config.members, config.strategy, config.timeoutSeconds);
    if (!members.length) return [transfer(config.noAnswerDestination, "NO_ANSWER")];
    // shortcut: members ring only their devices, not their simultaneous numbers; render each
    // member's numbers into the bridge if groups need them.
    return [
      action("set", "hangup_after_bridge=true"),
      action("set", "continue_on_fail=true"),
      action("set", "ignore_early_media=true"),
      action(
        "bridge",
        legs(
          members.map((member) => ({
            ...member,
            extensionId: target.extensionIds?.[member.number],
          })),
          config.strategy === "simultaneous" ? "," : "|",
        ),
      ),
      transfer(config.noAnswerDestination, "NO_ANSWER"),
    ];
  }

  if (config.kind === "schedule") {
    const open = isOpen(config.hours, call.now, call.timezone);
    return [transfer(open ? config.openDestination : config.closedDestination, "NORMAL_CLEARING")];
  }

  const menu = `ivr_${target.feature.id}`;
  // Replays keep counting tries; the hop limit ends a menu that repeats forever.
  const replay = [
    action("set", `pbx_ivr_tries=${call.tries + 1}`),
    action("transfer", `${menu} ${business}`),
  ];
  const menuTransfer = (destination: string | null) =>
    destination === "repeat" ? replay : [transfer(destination, "NORMAL_CLEARING")];
  if (call.destination === `${menu}_result`) {
    const entry = Object.hasOwn(config.entries, call.digit)
      ? config.entries[call.digit]
      : undefined;
    if (entry) return menuTransfer(entry);
    if (call.tries < config.repeats) return replay;
    return menuTransfer(call.digit ? config.invalidDestination : config.timeoutDestination);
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
