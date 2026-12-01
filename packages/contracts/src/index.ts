import { z } from "zod";
import {
  type actorSchema,
  callFeatureSnapshotSchema,
  callerBlocklistSchema,
  numberRouteSchema,
  numberSnapshotSchema,
  callLegSchema,
  extensionSnapshotSchema,
} from "./api.ts";

export type Actor = z.infer<typeof actorSchema>;
export type Role = Actor["role"];
export type ExtensionSnapshot = z.infer<typeof extensionSnapshotSchema>;
export type CallFeatureSnapshot = z.infer<typeof callFeatureSnapshotSchema>;
export type NumberRouteSnapshot = z.infer<typeof numberRouteSchema>;
export type NumberSnapshot = z.infer<typeof numberSnapshotSchema>;
export type CallLegEnded = z.infer<typeof callLegSchema>;

/**
 * 30/6 increments on answered time: anything up to 30 seconds bills as 30, then every further
 * started 6 seconds. Unanswered legs bill nothing.
 */
export function billableSeconds(answeredSeconds: CallLegEnded["answeredSeconds"]): number {
  if (answeredSeconds === 0) return 0;
  if (answeredSeconds <= 30) return 30;
  return Math.ceil(answeredSeconds / 6) * 6;
}
/**
 * Whether billing may charge for the leg: an answered placed external leg, or the caller's own leg
 * of an answered incoming call to a DID, which pays when the DID is toll-free. Every other leg is
 * free, so billing never receives it.
 */
export function mayCharge(
  leg: Pick<
    CallLegEnded,
    "answeredSeconds" | "external" | "direction" | "did" | "sourceLegId" | "sessionId"
  >,
): boolean {
  if (leg.answeredSeconds === 0) return false;
  if (leg.external) return true;
  // Legs FreeSWITCH rings for an incoming call inherit its direction and DID; only the caller's
  // own leg, whose id names the session, pays for a toll-free number.
  return leg.direction === "incoming" && leg.did !== null && leg.sourceLegId === leg.sessionId;
}

export const callLegRatedSchema = z.object({
  usageId: z.uuid(),
  leg: callLegSchema,
  costCents: z.string().regex(/^\d+(\.\d+)?$/),
  chargeCents: z.string().regex(/^\d+(\.\d+)?$/),
});

export const billingAccountUpdatedSchema = z.object({
  businessId: z.uuid(),
  status: z.enum(["pending", "active", "past_due"]),
  pastDueAt: z.iso.datetime().nullable(),
  recording: z.boolean().default(false).describe("Whether the call-recording add-on is paid up."),
  international: z
    .boolean()
    .default(false)
    .describe("Whether the international-calling add-on is paid up."),
  timezone: z.string().describe("Immutable IANA business time zone."),
  revision: z.int().positive(),
});

const envelope = {
  id: z.uuid(),
  contractVersion: z.literal(1),
  aggregateId: z.uuid(),
  aggregateVersion: z.int().positive(),
  occurredAt: z.iso.datetime(),
};

export const eventSchema = z
  .discriminatedUnion("type", [
    z.object({
      ...envelope,
      type: z.literal("extension.upserted"),
      payload: extensionSnapshotSchema,
    }),
    z.object({ ...envelope, type: z.literal("call.leg.ended"), payload: callLegSchema }),
    z.object({
      ...envelope,
      type: z.literal("business.departed"),
      payload: z.object({ businessId: z.uuid() }),
    }),
    z.object({
      ...envelope,
      type: z.literal("call_feature.upserted"),
      payload: callFeatureSnapshotSchema,
    }),
    z.object({
      ...envelope,
      type: z.literal("number_route.upserted"),
      payload: numberRouteSchema,
    }),
    z.object({ ...envelope, type: z.literal("number.upserted"), payload: numberSnapshotSchema }),
    z.object({
      ...envelope,
      type: z.literal("caller_blocklist.upserted"),
      payload: callerBlocklistSchema,
    }),
    z.object({ ...envelope, type: z.literal("call.leg.rated"), payload: callLegRatedSchema }),
    z.object({
      ...envelope,
      type: z.literal("billing.account.updated"),
      payload: billingAccountUpdatedSchema,
    }),
  ])
  .superRefine((event, context) => {
    if (event.type === "business.departed" && event.aggregateId !== event.payload.businessId)
      context.addIssue({
        code: "custom",
        message: "Business departure does not match its envelope",
      });
    if (
      (event.type === "billing.account.updated" || event.type === "caller_blocklist.upserted") &&
      (event.aggregateId !== event.payload.businessId ||
        event.aggregateVersion !== event.payload.revision)
    )
      context.addIssue({
        code: "custom",
        message: "Business snapshot does not match its envelope",
      });
    if (
      (event.type === "extension.upserted" ||
        event.type === "call_feature.upserted" ||
        event.type === "number_route.upserted" ||
        event.type === "number.upserted") &&
      (event.aggregateId !== event.payload.id || event.aggregateVersion !== event.payload.revision)
    ) {
      context.addIssue({
        code: "custom",
        message: "Snapshot does not match its envelope",
      });
    }
    if (event.type === "call.leg.ended" && event.aggregateId !== event.payload.sessionId) {
      context.addIssue({ code: "custom", message: "Call session does not match its envelope" });
    }
    if (event.type === "call.leg.rated" && event.aggregateId !== event.payload.leg.sessionId)
      context.addIssue({
        code: "custom",
        message: "Rated call session does not match its envelope",
      });
  });

export type Event = z.infer<typeof eventSchema>;
export type EventType = Event["type"];
export type EventPayloads = {
  [K in EventType]: Extract<Event, { type: K }>["payload"];
};

/**
 * The routing key an event is published with. Leg events carry whether billing may charge them, so
 * billing's queue receives only those legs.
 */
export function routingKey(type: string, payload: unknown): string {
  if (type !== "call.leg.ended") return type;
  return `${type}.${mayCharge(payload as CallLegEnded) ? "chargeable" : "free"}`;
}

// Declare durable queues before publishers start, including when consumers are not yet deployed.
export const subscriptions = {
  "telephony.extensions": "extension.upserted",
  "telephony.call_features": "call_feature.upserted",
  "telephony.number_routes": "number_route.upserted",
  "telephony.numbers": "number.upserted",
  "telephony.caller_blocklists": "caller_blocklist.upserted",
  "telephony.billing": "billing.account.updated",
  "calls_media.legs": "call.leg.ended",
  "calls_media.extensions": "extension.upserted",
  "calls_media.ratings": "call.leg.rated",
  "billing.legs": "call.leg.ended",
  "billing.departures": "business.departed",
} as const;

/** Binding keys of queues that receive only some routing keys of their event type. */
export const bindings: Partial<Record<keyof typeof subscriptions, string>> = {
  "calls_media.legs": "call.leg.ended.*",
  "billing.legs": "call.leg.ended.chargeable",
};
