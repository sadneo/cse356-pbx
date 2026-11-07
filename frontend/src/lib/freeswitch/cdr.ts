import { type Database, and, callLogs, eq, ivrFlows, tenants, voicemails } from "@pbx/db";
import { rateCall } from "@/lib/billing/engine";
import { z } from "zod";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Only the parts of the FreeSWITCH JSON CDR we use; everything else is ignored. */
const cdrSchema = z.object({
  variables: z.record(z.string(), z.unknown()),
  callflow: z
    .array(
      z.object({
        caller_profile: z
          .object({
            caller_id_number: z.string().optional(),
            destination_number: z.string().optional(),
            context: z.string().optional(),
          })
          .partial()
          .optional(),
      }),
    )
    .optional(),
});

export type CallOutcome = "answered" | "busy" | "no_answer" | "failed" | "blocked";

export interface ParsedCdr {
  callUuid: string;
  tenantId: string | null;
  ivrFlowId: string | null;
  callerNumber: string | null;
  calleeNumber: string | null;
  didNumber: string | null;
  extensionNumber: string | null;
  directionHint: "incoming" | "outgoing" | "internal" | null;
  billNumber: string | null;
  startedAt: Date;
  answeredAt: Date | null;
  endedAt: Date;
  durationSec: number;
  billSec: number;
  hangupCause: string | null;
  outcome: CallOutcome;
  details: Record<string, unknown>;
}

/** Epoch seconds as FreeSWITCH writes them ("0" or missing means "never happened"). */
function epochToDate(value: unknown): Date | null {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return new Date(seconds * 1000);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** FreeSWITCH stores SIP URI parts percent-encoded ("%2B1555..." for "+1555..."). */
function decodeUriPart(value: string | null): string | null {
  if (value === null) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function wholeSeconds(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

function directionHint(value: unknown): "incoming" | "outgoing" | "internal" | null {
  const raw = text(value);
  if (raw === "incoming" || raw === "outgoing" || raw === "internal") return raw;
  return null;
}

function inferOutcome(
  variables: Record<string, unknown>,
  answeredAt: Date | null,
  hangupCause: string | null,
): CallOutcome {
  if (text(variables.pbx_outcome) === "blocked") return "blocked";
  if (answeredAt) return "answered";
  if (hangupCause === "USER_BUSY" || hangupCause === "CALL_REJECTED") return "busy";
  if (
    hangupCause === "NO_ANSWER" ||
    hangupCause === "NO_USER_RESPONSE" ||
    hangupCause === "USER_NOT_REGISTERED" ||
    hangupCause === "ALLOTTED_TIMEOUT" ||
    hangupCause === "SUBSCRIBER_ABSENT"
  ) {
    return "no_answer";
  }
  return "failed";
}

/**
 * Converts a raw FreeSWITCH JSON CDR into a call log row. Returns null when the document does not
 * describe a call (no uuid or no timestamps), so garbage cannot create rows.
 */
export function parseCdr(input: unknown): ParsedCdr | null {
  const result = cdrSchema.safeParse(input);
  if (!result.success) return null;
  const { variables, callflow } = result.data;

  const callUuid = text(variables.uuid);
  if (!callUuid || !UUID_PATTERN.test(callUuid)) return null;
  // B-leg CDRs would double-count PSTN time already captured on the A-leg via pbx_bill_number.
  if (text(variables.is_outbound) === "true") return null;

  const endedAt = epochToDate(variables.end_epoch);
  const startedAt = epochToDate(variables.start_epoch) ?? epochToDate(variables.created_epoch);
  if (!startedAt || !endedAt) return null;

  const profile = callflow?.[0]?.caller_profile;
  const tenantId = text(variables.tenant_id);
  const flowId = text(variables.ivr_flow_id);
  const hangupCause = text(variables.hangup_cause);
  const answeredAt = epochToDate(variables.answer_epoch);

  return {
    callUuid,
    tenantId: tenantId && UUID_PATTERN.test(tenantId) ? tenantId : null,
    ivrFlowId: flowId && UUID_PATTERN.test(flowId) ? flowId : null,
    callerNumber: text(profile?.caller_id_number) ?? decodeUriPart(text(variables.sip_from_user)),
    // The number the caller dialled. The destination in the callflow cannot be used because every
    // IVR step is a transfer to an internal "node~..." extension that replaces it.
    calleeNumber:
      decodeUriPart(text(variables.sip_req_user)) ??
      text(callflow?.[callflow.length - 1]?.caller_profile?.destination_number),
    didNumber: text(variables.pbx_did),
    extensionNumber: text(variables.extension_number),
    directionHint: directionHint(variables.pbx_direction),
    billNumber: text(variables.pbx_bill_number),
    startedAt,
    answeredAt,
    endedAt,
    durationSec: wholeSeconds(variables.duration),
    billSec: wholeSeconds(variables.billsec),
    hangupCause,
    outcome: inferOutcome(variables, answeredAt, hangupCause),
    details: {
      readCodec: text(variables.read_codec),
      writeCodec: text(variables.write_codec),
      userAgent: text(variables.sip_user_agent),
      remoteMediaIp: text(variables.remote_media_ip),
      context: text(profile?.context),
      pbxOutcome: text(variables.pbx_outcome),
    },
  };
}

/**
 * Stores a CDR. Re-delivery of the same call (FreeSWITCH retries on errors) is ignored thanks to the
 * unique call uuid. Also copies the caller number to voicemails recorded during the call, because the
 * upload script never receives it (it is attacker controlled and not passed on a command line).
 */
export async function storeCdr(db: Database, cdr: ParsedCdr): Promise<{ stored: boolean }> {
  // Foreign keys must point at real rows; stale ids (deleted tenant or flow) are stored as null.
  let tenantId = cdr.tenantId;
  if (tenantId) {
    const [tenant] = await db
      .select({ id: tenants.id })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);
    if (!tenant) tenantId = null;
  }
  let ivrFlowId = cdr.ivrFlowId;
  if (ivrFlowId) {
    const [flow] = await db
      .select({ id: ivrFlows.id })
      .from(ivrFlows)
      .where(eq(ivrFlows.id, ivrFlowId))
      .limit(1);
    if (!flow) ivrFlowId = null;
  }

  const rated = tenantId
    ? await rateCall(db, {
        tenantId,
        startedAt: cdr.startedAt,
        answeredSec: cdr.billSec,
        destination: cdr.calleeNumber,
        didNumber: cdr.didNumber,
        directionHint: cdr.directionHint,
        billNumber: cdr.billNumber,
      })
    : {
        direction: cdr.directionHint,
        vendor: null,
        didNumber: cdr.didNumber,
        billableSec: 0,
        costCents: 0,
        chargeCents: 0,
      };

  const inserted = await db
    .insert(callLogs)
    .values({
      tenantId,
      ivrFlowId,
      callUuid: cdr.callUuid,
      direction: rated.direction,
      callerNumber: cdr.callerNumber,
      calleeNumber: cdr.calleeNumber,
      didNumber: rated.didNumber,
      extensionNumber: cdr.extensionNumber,
      startedAt: cdr.startedAt,
      answeredAt: cdr.answeredAt,
      endedAt: cdr.endedAt,
      durationSec: cdr.durationSec,
      billSec: cdr.billSec,
      billableSec: rated.billableSec,
      hangupCause: cdr.hangupCause,
      outcome: cdr.outcome,
      vendor: rated.vendor,
      costCents: rated.costCents,
      chargeCents: rated.chargeCents,
      details: cdr.details,
    })
    .onConflictDoNothing({ target: callLogs.callUuid })
    .returning({ id: callLogs.id });

  if (tenantId && cdr.callerNumber) {
    await db
      .update(voicemails)
      .set({ callerNumber: cdr.callerNumber })
      .where(and(eq(voicemails.callUuid, cdr.callUuid), eq(voicemails.tenantId, tenantId)));
  }
  return { stored: inserted.length > 0 };
}
