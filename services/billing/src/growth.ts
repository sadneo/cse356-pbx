import { and, eq, gte, lt, or, sql } from "drizzle-orm";
import { Temporal } from "temporal-polyfill";
import { identityClient } from "@pbx/runtime/auth";
import { invoices, type Database } from "./schema.ts";

export async function customerGrowth(db: Database, at = new Date()) {
  const hour = 3_600_000;
  const local = Temporal.Instant.fromEpochMilliseconds(at.getTime()).toZonedDateTimeISO(
    "America/New_York",
  );
  const start = new Date(local.startOfDay().subtract({ days: 6 }).epochMilliseconds);
  const previousStart = new Date(local.startOfDay().subtract({ days: 13 }).epochMilliseconds);
  const previousEnd = new Date(local.subtract({ days: 7 }).epochMilliseconds);
  const bucket = sql<string>`to_char(date_trunc('hour', ${invoices.paidAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
  const [signups, previousSignups, activations] = await Promise.all([
    identityClient().businessSignups({ from: start.toISOString(), to: at.toISOString() }),
    identityClient().businessSignups({
      from: previousStart.toISOString(),
      to: previousEnd.toISOString(),
    }),
    db
      .select({ hour: bucket, count: sql<number>`count(*)::int` })
      .from(invoices)
      .where(
        and(
          eq(invoices.kind, "signup"),
          eq(invoices.status, "paid"),
          or(
            and(gte(invoices.paidAt, previousStart), lt(invoices.paidAt, previousEnd)),
            and(gte(invoices.paidAt, start), lt(invoices.paidAt, at)),
          ),
        ),
      )
      .groupBy(bucket),
  ]);
  const signupCounts = new Map(signups.hours.map((row) => [Date.parse(row.hour), row.count]));
  const activationCounts = new Map(activations.map((row) => [Date.parse(row.hour), row.count]));
  const hours = Array.from(
    { length: Math.floor((at.getTime() - start.getTime()) / hour) + 1 },
    (_, index) => {
      const instant = start.getTime() + index * hour;
      return {
        hour: new Date(instant).toISOString(),
        signups: signupCounts.get(instant) ?? 0,
        activations: activationCounts.get(instant) ?? 0,
      };
    },
  ).reverse();
  const previous = (counts: Map<number, number>) =>
    [...counts].reduce((sum, [instant, count]) => sum + (instant < start.getTime() ? count : 0), 0);
  return {
    periodStart: start.toISOString(),
    periodEnd: at.toISOString(),
    signups: hours.reduce((sum, row) => sum + row.signups, 0),
    activations: hours.reduce((sum, row) => sum + row.activations, 0),
    previousSignups: previousSignups.hours.reduce((sum, row) => sum + row.count, 0),
    previousActivations: previous(activationCounts),
    hours,
  };
}
