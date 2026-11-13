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
