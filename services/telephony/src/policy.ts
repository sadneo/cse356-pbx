import { parsePhoneNumberFromString } from "libphonenumber-js";
import { findRoute, rateDecks, type Vendor } from "@pbx/contracts/rates";

export function authorizeExternalLeg(
  leg: { external: boolean; international?: boolean },
  policy:
    | { status: "pending" | "active" | "past_due"; pastDueAt: Date | null; international?: boolean }
    | undefined,
  now = new Date(),
) {
  if (!leg.external) return { allowed: true, reason: "permitted" as const };
  if (!policy) return { allowed: false, reason: "billing_unavailable" as const };
  if (
    policy.status === "pending" ||
    policy.status === "past_due" ||
    (policy.pastDueAt && policy.pastDueAt.getTime() <= now.getTime())
  )
    return { allowed: false, reason: "past_due" as const };
  if (leg.international && !policy.international)
    return { allowed: false, reason: "international_not_enabled" as const };
  return { allowed: true, reason: "permitted" as const };
}

/**
 * A caller ID or dialed number in E.164, or null when it is not a phone number. Numbers read as US
 * numbers first (national, `1` + national, or `011` international); otherwise they are taken as
 * international numbers sent without `+`.
 */
export function callerE164(callerId: string): string | null {
  const us = parsePhoneNumberFromString(callerId, "US");
  const number = us?.isPossible()
    ? us
    : parsePhoneNumberFromString(`+${callerId.replace(/^\+/, "")}`);
  return number?.isPossible() ? number.number : null;
}

/**
 * A dialed number in E.164, or null. US numbers are dialed as 10 digits or `1` + 10 digits; any
 * number as E.164 (`+`) or with the `011` international prefix.
 */
export function dialedE164(dialed: string): string | null {
  const international = /^\d{10}$/.test(dialed)
    ? `+1${dialed}`
    : /^1\d{10}$/.test(dialed)
      ? `+${dialed}`
      : /^011\d+$/.test(dialed)
        ? `+${dialed.slice(3)}`
        : dialed;
  if (!/^\+[1-9]\d{5,14}$/.test(international)) return null;
  const number = parsePhoneNumberFromString(international);
  return number?.isPossible() ? number.number : null;
}

/**
 * Where an outbound call to `dialed` goes: the vendor whose rate deck has the longest matching
 * prefix (the same rule Billing rates by), after the business's billing checks. Kamailio presents
 * `callerId` as the caller. Refusals carry the number in E.164 when it is one, for the call record.
 */
export function routeOutbound(
  dialed: string,
  policy: Parameters<typeof authorizeExternalLeg>[1],
  callerId: string | undefined,
  now = new Date(),
):
  | { allowed: true; e164: string; vendor: Vendor; callerId: string }
  | { allowed: false; reason: string; e164: string | null } {
  const e164 = dialedE164(dialed);
  const route = e164 && findRoute(rateDecks, e164);
  if (!e164 || !route) return { allowed: false, reason: "unroutable", e164 };
  const authorization = authorizeExternalLeg(
    { external: true, international: route.vendor === "intl" },
    policy,
    now,
  );
  if (!authorization.allowed) return { allowed: false, reason: authorization.reason, e164 };
  if (!callerId) return { allowed: false, reason: "no_caller_id", e164 };
  return { allowed: true, e164, vendor: route.vendor, callerId };
}
