type Policy = {
  status: "pending" | "active" | "past_due";
  pastDueAt: Date | null;
  callRecordingThrough?: Date | null;
  internationalCallingThrough?: Date | null;
};

const covered = (through: Date | null | undefined, now: Date) =>
  !!through && through.getTime() > now.getTime();

/** Whether a new call leg may be placed, and whether the call should be recorded. */
export function authorizeCall(
  leg: { external: boolean; international?: boolean },
  policy: Policy | undefined,
  now = new Date(),
) {
  const record = covered(policy?.callRecordingThrough, now);
  if (!leg.external) return { allowed: true, reason: "permitted" as const, record };
  if (!policy) return { allowed: false, reason: "billing_unavailable" as const, record };
  if (
    policy.status === "pending" ||
    policy.status === "past_due" ||
    (policy.pastDueAt && policy.pastDueAt.getTime() <= now.getTime())
  )
    return { allowed: false, reason: "past_due" as const, record };
  if (leg.international && !covered(policy.internationalCallingThrough, now))
    return { allowed: false, reason: "international_not_enabled" as const, record };
  return { allowed: true, reason: "permitted" as const, record };
}
