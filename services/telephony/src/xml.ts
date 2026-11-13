import type { CallFeatureSnapshot, ExtensionSnapshot } from "@pbx/contracts";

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
// shortcut: placeholder tone until IVR greeting upload exists; switch to the asset URL then.
const greeting = "tone_stream://%(250,100,440,480);loops=2";

export const divertReasons = ["always", "busy", "noanswer"] as const;
export type DivertReason = (typeof divertReasons)[number];

/** Trusted call state from FreeSWITCH's dialplan request, already validated by the caller. */
export interface CallContext {
  businessId: string;
  /** `public` for calls Kamailio hands over, `business_<id>` after our own transfers. */
  context: string;
  /**
   * Internal number, `feature_<id>` (a feature reached by id, possibly numberless),
   * `ivr_<id>` (menu replay), or `ivr_<id>_result` (digit handling).
   */
  destination: string;
  /** Why Kamailio diverted a call to an extension; null when it dialed a feature number. */
  reason: DivertReason | null;
  /** Set once a call has been forwarded, so later extension legs never forward again. */
  forwarded: boolean;
  digit: string;
  tries: number;
  hops: number;
}

export type DialTarget =
  | {
      extension: Pick<
        ExtensionSnapshot,
        "number" | "forwardAlways" | "forwardBusy" | "forwardNoAnswer"
      >;
    }
  | { feature: { id: string; config: CallFeatureSnapshot["config"] } };

const action = (application: string, data?: string) =>
  `<action application="${application}"${data === undefined ? "" : ` data="${escapeXml(data)}"`}/>`;

export function dialplanXml(call: CallContext, target: DialTarget | undefined): string {
  const actions = target && route(call, target);
  if (!actions) return notFound;
  return `<?xml version="1.0"?>
<document type="freeswitch/xml"><section name="dialplan"><context name="${escapeXml(call.context)}"><extension name="pbx"><condition field="destination_number" expression="^${escapeXml(call.destination)}$">
${[action("set", `pbx_business_id=${call.businessId}`), action("set", `pbx_hops=${call.hops + 1}`), ...actions].join("\n")}
</condition></extension></context></section></document>`;
}

function route(call: CallContext, target: DialTarget): string[] {
  if (call.hops >= maxHops) return [action("hangup", "EXCHANGE_ROUTING_ERROR")];
  // Destinations are internal numbers or feature ids.
  const transfer = (destination: string | null, cause: string) =>
    destination
      ? action(
          "transfer",
          `${/^\d+$/.test(destination) ? destination : `feature_${destination}`} XML business_${call.businessId}`,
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

  if ("extension" in target) {
    const extension = target.extension;
    if (call.reason) {
      const forward = {
        always: extension.forwardAlways,
        busy: extension.forwardBusy,
        noanswer: extension.forwardNoAnswer,
      }[call.reason];
      return [
        action("set", "pbx_forwarded=true"),
        transfer(
          call.forwarded ? null : forward,
          call.reason === "busy" ? "USER_BUSY" : "NO_ANSWER",
        ),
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

  const menu = `ivr_${target.feature.id}`;
  if (call.destination === `${menu}_result`) {
    const entry = Object.hasOwn(config.entries, call.digit)
      ? config.entries[call.digit]
      : undefined;
    if (entry) return [transfer(entry, "NORMAL_CLEARING")];
    if (call.tries < config.repeats)
      return [
        action("set", `pbx_ivr_tries=${call.tries + 1}`),
        action("transfer", `${menu} XML business_${call.businessId}`),
      ];
    return [
      transfer(
        call.digit ? config.invalidDestination : config.timeoutDestination,
        "NORMAL_CLEARING",
      ),
    ];
  }
  return [
    action("answer"),
    // Entering by number or id starts a fresh menu; replays keep the count set by the result step.
    ...(call.destination === menu ? [] : [action("set", "pbx_ivr_tries=0")]),
    action("unset", "pbx_digit"),
    action(
      "play_and_get_digits",
      `1 1 1 ${config.timeoutSeconds * 1000} none ${greeting} silence_stream://250 pbx_digit [0-9*#]`,
    ),
    action("transfer", `${menu}_result XML business_${call.businessId}`),
  ];
}
