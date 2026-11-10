import type { CallLegEnded } from "@pbx/contracts";
import { ORPCError } from "@orpc/server";
import { callLegSchema, callVendor, id } from "@pbx/contracts/api";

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

export function parseFreeSwitchCdr(input: Record<string, unknown>): CallLegEnded {
  const v = input.variables as Record<string, unknown> | undefined;
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw new ORPCError("BAD_REQUEST", { message: "Missing CDR variables" });
  const callId = id.safeParse(v.uuid);
  if (!callId.success) throw new ORPCError("BAD_REQUEST", { message: "Invalid call UUID" });
  const answeredAt = epoch(v.answer_epoch, false);
  const cause = v.hangup_cause;
  const direction = v.pbx_direction;
  if (!["incoming", "outgoing", "internal"].includes(direction as string))
    throw new ORPCError("BAD_REQUEST", { message: "Missing call direction" });
  const answeredSeconds = Number(v.billsec ?? 0);
  if (!Number.isSafeInteger(answeredSeconds) || answeredSeconds < 0)
    throw new ORPCError("BAD_REQUEST", { message: "Invalid billsec" });
  // Reject an unknown vendor at intake instead of storing it: a misconfigured FreeSWITCH then
  // fails loudly while it is being set up, rather than producing legs Billing cannot rate.
  // FreeSWITCH must retry rejected CDRs once the configuration is fixed.
  const vendor = v.pbx_vendor === undefined || v.pbx_vendor === "" ? null : v.pbx_vendor;
  if (vendor !== null && !callVendor.safeParse(vendor).success)
    throw new ORPCError("BAD_REQUEST", { message: "Invalid pbx_vendor; expected us or intl" });
  // Every placed external leg leaves through a PSTN vendor, and Billing needs that vendor's rate
  // deck to compute its cost, so an external leg without one is rejected for the same reason.
  const external = v.pbx_external === "true";
  if (external && vendor === null)
    throw new ORPCError("BAD_REQUEST", { message: "External legs require pbx_vendor" });
  const startedAt = epoch(v.start_epoch ?? v.created_epoch, true)!;
  const endedAt = epoch(v.end_epoch, true)!;
  if (endedAt < startedAt || (answeredAt && (answeredAt < startedAt || answeredAt > endedAt)))
    throw new ORPCError("BAD_REQUEST", { message: "Invalid call timestamp ordering" });
  const parsed = callLegSchema.safeParse({
    source: "freeswitch",
    sourceLegId: callId.data,
    sessionId: v.pbx_session_id ?? v.uuid,
    businessId: v.pbx_business_id,
    direction: direction as CallLegEnded["direction"],
    caller: v.pbx_caller ?? v.sip_from_user ?? "unknown",
    callee: v.pbx_callee ?? v.destination_number ?? v.sip_req_user ?? "unknown",
    extensionId: v.pbx_extension_id ?? null,
    did: typeof v.pbx_did === "string" ? v.pbx_did : null,
    external,
    vendor,
    startedAt,
    answeredAt,
    endedAt,
    answeredSeconds,
    outcome:
      v.pbx_outcome === "blocked"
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
                ].includes(cause as string)
              ? "no_answer"
              : "failed",
  });
  if (!parsed.success)
    throw new ORPCError("BAD_REQUEST", { message: "Invalid call-leg accounting fields" });
  return parsed.data;
}
