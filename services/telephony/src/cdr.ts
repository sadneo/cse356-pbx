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

const sipOutcome = (code: number) =>
  [486, 600, 603].includes(code) ? "busy" : [408, 480, 487].includes(code) ? "no_answer" : "failed";

/** A direct extension-to-extension call; the row id identifies both the session and its one leg. */
export function kamailioLeg(row: KamailioCdr): CallLegEnded {
  return callLegSchema.parse({
    source: "kamailio",
    sourceLegId: row.id,
    sessionId: row.id,
    businessId: row.businessId,
    direction: "internal",
    caller: row.caller,
    callee: row.callee,
    extensionId: row.extensionId,
    did: null,
    external: false,
    vendor: null,
    startedAt: row.startedAt.toISOString(),
    answeredAt: row.answeredAt?.toISOString() ?? null,
    endedAt: row.endedAt.toISOString(),
    answeredSeconds: row.answeredAt
      ? Math.max(0, Math.floor((row.endedAt.getTime() - row.answeredAt.getTime()) / 1000))
      : 0,
    outcome: row.answeredAt ? "answered" : sipOutcome(row.sipCode),
  });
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
  const parsedVendor = callVendor.nullable().safeParse(v.pbx_vendor || null);
  if (!parsedVendor.success)
    throw new ORPCError("BAD_REQUEST", { message: "Invalid pbx_vendor; expected us or intl" });
  const vendor = parsedVendor.data;
  const external = v.pbx_external === "true";
  if (external && vendor === null)
    throw new ORPCError("BAD_REQUEST", { message: "External legs require pbx_vendor" });
  // A SIP failure reply (a vendor's, or the other leg's for the caller) is more precise than the
  // hangup cause, which merges 402, 403, and 603 into CALL_REJECTED.
  const failure = Number(v.sip_invite_failure_status);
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
          : failure >= 400
            ? sipOutcome(failure)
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
