import type { CallLegEnded } from "@pbx/contracts";
import { ORPCError } from "@orpc/server";
import { callLegSchema, callVendor, id } from "@pbx/contracts/api";
import { z } from "zod";

function epoch(value: unknown, required: boolean): string | null {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    if (required) throw new ORPCError("BAD_REQUEST", { message: "Missing call timestamps" });
    return null;
  }
  const result = new Date(seconds * 1000);
  if (!Number.isFinite(result.getTime()))
    throw new ORPCError("BAD_REQUEST", { message: "Invalid call timestamp" });
  return result.toISOString();
}

export interface KamailioCdr {
  id: string;
  businessId: string;
  extensionId: string | null;
  caller: string;
  callee: string;
  startedAt: Date;
  answeredAt: Date | null;
  endedAt: Date;
  sipCode: number;
  vendor: "us" | "intl" | null;
  did: string | null;
  sessionId: string | null;
  blocked: boolean;
}

const epochDate = z
  .number()
  .positive()
  .transform((seconds) => new Date(seconds * 1000));
// One line of Kamailio's spool (route[CALL_RECORD] in kamailio.cfg); empty strings are nulls.
const spooledCdr = z.object({
  callId: z.string().min(1),
  fromTag: z.string().min(1),
  businessId: id,
  extensionId: z.union([id, z.literal("").transform(() => null)]),
  caller: z.string(),
  callee: z.string(),
  startedAt: epochDate,
  answeredAt: z.union([epochDate, z.literal(0).transform(() => null)]),
  endedAt: epochDate,
  sipCode: z.int().min(100).max(699),
  // Absent from lines spooled before PSTN calls.
  vendor: z
    .union([callVendor, z.literal("")])
    .optional()
    .transform((value) => value || null),
  did: z
    .string()
    .optional()
    .transform((value) => value || null),
  sessionId: z
    .union([id, z.literal("")])
    .optional()
    .transform((value) => value || null),
  blocked: z
    .enum(["true", ""])
    .optional()
    .transform((value) => value === "true"),
});

/** Parses a spooled file; the whole file is rejected if any line is invalid. Blank lines are skipped. */
export function parseKamailioSpool(text: string) {
  const parsed = z.array(spooledCdr).safeParse(
    text
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => {
        try {
          return JSON.parse(line) as unknown;
        } catch {
          return line;
        }
      }),
  );
  if (!parsed.success)
    throw new ORPCError("BAD_REQUEST", { message: "Invalid Kamailio call record" });
  return parsed.data;
}

/**
 * A direct extension-to-extension call, a PSTN leg (one with a vendor), or a blocked PSTN call
 * that never reached a vendor and is not billed. The row id identifies the leg, and the session
 * too unless FreeSWITCH placed the leg within its own session. `calleeExtensionId` is the
 * extension a direct call rang; Kamailio records only the calling one.
 */
export function kamailioLeg(
  row: KamailioCdr,
  calleeExtensionId: string | null = null,
): CallLegEnded {
  return callLegSchema.parse({
    source: "kamailio",
    sourceLegId: row.id,
    sessionId: row.sessionId ?? row.id,
    businessId: row.businessId,
    direction: row.vendor || row.blocked ? "outgoing" : "internal",
    caller: row.caller,
    callee: row.callee,
    extensionId: row.extensionId,
    extensionIds: distinct([row.extensionId, calleeExtensionId]),
    did: row.did,
    external: row.vendor !== null,
    vendor: row.vendor,
    startedAt: row.startedAt.toISOString(),
    answeredAt: row.answeredAt?.toISOString() ?? null,
    endedAt: row.endedAt.toISOString(),
    answeredSeconds: row.answeredAt
      ? Math.max(0, Math.floor((row.endedAt.getTime() - row.answeredAt.getTime()) / 1000))
      : 0,
    outcome: row.blocked
      ? "blocked"
      : row.answeredAt
        ? "answered"
        : [486, 600, 603].includes(row.sipCode)
          ? "busy"
          : [408, 480, 487].includes(row.sipCode)
            ? "no_answer"
            : "failed",
  });
}

/** The distinct non-empty strings among `values`, in order. */
function distinct(values: unknown[]): string[] {
  return [...new Set(values.filter((v): v is string => typeof v === "string" && v !== ""))];
}

export function parseFreeSwitchCdr(input: Record<string, unknown>): CallLegEnded {
  const v = input.variables as Record<string, unknown> | undefined;
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw new ORPCError("BAD_REQUEST", { message: "Missing CDR variables" });
  const callId = id.safeParse(v.uuid);
  if (!callId.success) throw new ORPCError("BAD_REQUEST", { message: "Invalid call UUID" });
  const answeredAt = epoch(v.answer_epoch, false);
  // An unanswered caller's leg ends normally once its bridge fails; the bridge's result says why.
  const cause = (!answeredAt && v.originate_disposition) || v.hangup_cause;
  const direction = v.pbx_direction;
  if (!["incoming", "outgoing", "internal"].includes(direction as string))
    throw new ORPCError("BAD_REQUEST", { message: "Missing call direction" });
  const answeredSeconds = Number(v.billsec ?? 0);
  if (!Number.isSafeInteger(answeredSeconds) || answeredSeconds < 0)
    throw new ORPCError("BAD_REQUEST", { message: "Invalid billsec" });
  const parsedVendor = callVendor.nullable().safeParse(v.pbx_vendor || null);
  if (!parsedVendor.success)
    throw new ORPCError("BAD_REQUEST", { message: "Invalid pbx_vendor; expected us or intl" });
  const vendor = parsedVendor.data;
  const external = v.pbx_external === "true";
  if (external && vendor === null)
    throw new ORPCError("BAD_REQUEST", { message: "External legs require pbx_vendor" });
  const startedAt = epoch(v.start_epoch ?? v.created_epoch, true)!;
  const endedAt = epoch(v.end_epoch, true)!;
  if (endedAt < startedAt || (answeredAt && (answeredAt < startedAt || answeredAt > endedAt)))
    throw new ORPCError("BAD_REQUEST", { message: "Invalid call timestamp ordering" });
  // Extensions and voicemail boxes the dialplan routed this call to, oldest first (see xml.ts).
  const targets =
    typeof v.pbx_target_extension_ids === "string"
      ? v.pbx_target_extension_ids.split(":").filter(Boolean)
      : [];
  const parsed = callLegSchema.safeParse({
    source: "freeswitch",
    sourceLegId: callId.data,
    sessionId: v.pbx_session_id ?? v.uuid,
    businessId: v.pbx_business_id,
    direction: direction as CallLegEnded["direction"],
    caller: v.pbx_caller ?? v.sip_from_user ?? "unknown",
    callee: v.pbx_callee ?? v.destination_number ?? v.sip_req_user ?? "unknown",
    // A leg FreeSWITCH placed to an extension names it; others carry the calling extension, or
    // for incoming calls the answering extension or the routed extension when no phone answered.
    extensionId:
      v.pbx_leg_extension_id ??
      v.pbx_extension_id ??
      v.pbx_answered_extension_id ??
      targets.at(-1) ??
      null,
    extensionIds: distinct([
      v.pbx_extension_id,
      v.pbx_leg_extension_id,
      v.pbx_answered_extension_id,
      ...targets,
    ]),
    did: typeof v.pbx_did === "string" ? v.pbx_did : null,
    external,
    vendor,
    startedAt,
    answeredAt,
    endedAt,
    answeredSeconds,
    outcome:
      // Kamailio refuses a PSTN leg the business may not place with "Blocked <reason>".
      v.pbx_outcome === "blocked" ||
      String(v.sip_invite_failure_phrase ?? "").startsWith("Blocked ")
        ? "blocked"
        : answeredAt
          ? "answered"
          : cause === "USER_BUSY" || cause === "CALL_REJECTED"
            ? "busy"
            : [
                  "NO_ANSWER",
                  "NO_USER_RESPONSE",
                  "USER_NOT_REGISTERED",
                  "ALLOTTED_TIMEOUT",
                  "SUBSCRIBER_ABSENT",
                  // Rang until the caller gave up, another phone answered, or it was picked up.
                  "ORIGINATOR_CANCEL",
                  "LOSE_RACE",
                  "PICKED_OFF",
                ].includes(cause as string)
              ? "no_answer"
              : "failed",
  });
  if (!parsed.success)
    throw new ORPCError("BAD_REQUEST", { message: "Invalid call-leg accounting fields" });
  return parsed.data;
}
