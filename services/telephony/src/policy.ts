export function authorizeExternalLeg(
  external: boolean,
  policy: { status: "pending" | "active" | "past_due"; pastDueAt: Date | null } | undefined,
  now = new Date(),
) {
  if (!external) return { allowed: true, reason: "permitted" as const };
  if (!policy) return { allowed: false, reason: "billing_unavailable" as const };
  if (
    policy.status === "pending" ||
    policy.status === "past_due" ||
    (policy.pastDueAt && policy.pastDueAt.getTime() <= now.getTime())
  )
    return { allowed: false, reason: "past_due" as const };
  return { allowed: true, reason: "permitted" as const };
}
