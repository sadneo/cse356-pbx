import { findRoute, rateDecks, type Vendor } from "@pbx/contracts/rates";
import { authorizeExternalLeg } from "./policy.ts";

/** A placeable leg to an outside number, or why it was refused. */
export type ExternalLeg =
  | {
      /** Bridge dial string for the vendor gateway, with per-leg caller ID and CDR variables. */
      dial: string;
      /** The destination in E.164. */
      number: string;
      vendor: Vendor;
      /** The business number presented as caller ID. */
      callerId: string;
    }
  | {
      dial: null;
      number: string | null;
      /** Refused by account policy (outcome `blocked`) rather than by an unreachable number. */
      blocked: boolean;
      /** FreeSWITCH hangup cause; it picks the SIP reply. */
      cause: "INVALID_NUMBER_FORMAT" | "NO_ROUTE_DESTINATION" | "OUTGOING_CALL_BARRED";
    };

/** US numbers may be dialed as 10 digits or 1 + 10 digits; any number as E.164 or with 011. */
function normalize(dialed: string): string | null {
  const match = /^(?:\+([1-9]\d{5,14})|011([1-9]\d{5,14})|1?([2-9]\d{9}))$/.exec(dialed);
  if (!match) return null;
  return match[3] ? `+1${match[3]}` : `+${match[1] ?? match[2]}`;
}

/**
 * Decides one new leg to an outside number: the vendor with the longest matching rate-deck prefix,
 * a fresh financial authorization, and the business's caller ID. Every placed external leg
 * (dialed, forwarded, ringing, or transferred) must go through here.
 */
export function externalLeg(
  dialed: string,
  account: { policy: Parameters<typeof authorizeExternalLeg>[1]; callerId: string | null },
  now = new Date(),
): ExternalLeg {
  const number = normalize(dialed);
  if (!number) return { dial: null, number, blocked: false, cause: "INVALID_NUMBER_FORMAT" };
  const vendor = findRoute(rateDecks, number)?.vendor;
  if (!vendor) return { dial: null, number, blocked: false, cause: "NO_ROUTE_DESTINATION" };
  // The international vendor carries everything outside the US, which needs the add-on.
  const authorization = authorizeExternalLeg(
    { external: true, international: vendor === "intl" },
    account.policy,
    now,
  );
  const callerId = account.callerId;
  if (!authorization.allowed || !callerId)
    return { dial: null, number, blocked: true, cause: "OUTGOING_CALL_BARRED" };
  return {
    dial: `[pbx_external=true,pbx_vendor=${vendor},pbx_callee=${number},origination_caller_id_number=${callerId}]sofia/gateway/${vendor}/${number}`,
    number,
    vendor,
    callerId,
  };
}
