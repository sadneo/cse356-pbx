import { z } from "zod";
import {
  type actorSchema,
  blockedCallerSnapshotSchema,
  callFeatureSnapshotSchema,
  type callFeatureInputConfigSchema,
  numberRouteSchema,
  numberSnapshotSchema,
  callLegSchema,
  extensionSnapshotSchema,
} from "./api.ts";

export type Actor = z.infer<typeof actorSchema>;
export type Role = Actor["role"];
export type ExtensionSnapshot = z.infer<typeof extensionSnapshotSchema>;
export type CallFeatureSnapshot = z.infer<typeof callFeatureSnapshotSchema>;
/** Call feature settings as clients send them. */
export type CallFeatureInputConfig = z.infer<typeof callFeatureInputConfigSchema>;
export type BlockedCallerSnapshot = z.infer<typeof blockedCallerSnapshotSchema>;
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
  revision: z.int().positive(),
});

export interface EventPayloads {
  "extension.upserted": ExtensionSnapshot;
  "call.leg.ended": CallLegEnded;
  "call_feature.upserted": CallFeatureSnapshot;
  "number_route.upserted": NumberRouteSnapshot;
  "blocked_caller.upserted": BlockedCallerSnapshot;
  "number.upserted": NumberSnapshot;
  "call.leg.rated": z.infer<typeof callLegRatedSchema>;
  "billing.account.updated": z.infer<typeof billingAccountUpdatedSchema>;
}

export type EventType = keyof EventPayloads;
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
      type: z.literal("call_feature.upserted"),
      payload: callFeatureSnapshotSchema,
    }),
    z.object({
      ...envelope,
      type: z.literal("number_route.upserted"),
      payload: numberRouteSchema,
    }),
    z.object({
      ...envelope,
      type: z.literal("blocked_caller.upserted"),
      payload: blockedCallerSnapshotSchema,
    }),
    z.object({ ...envelope, type: z.literal("number.upserted"), payload: numberSnapshotSchema }),
    z.object({ ...envelope, type: z.literal("call.leg.rated"), payload: callLegRatedSchema }),
    z.object({
      ...envelope,
      type: z.literal("billing.account.updated"),
      payload: billingAccountUpdatedSchema,
    }),
  ])
  .superRefine((event, context) => {
    if (
      event.type === "billing.account.updated" &&
      (event.aggregateId !== event.payload.businessId ||
        event.aggregateVersion !== event.payload.revision)
    )
      context.addIssue({ code: "custom", message: "Billing account does not match its envelope" });
    if (
      (event.type === "extension.upserted" ||
        event.type === "call_feature.upserted" ||
        event.type === "number_route.upserted" ||
        event.type === "blocked_caller.upserted" ||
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

// Declare durable queues before publishers start, including when consumers are not yet deployed.
export const subscriptions = {
  "telephony.extensions": "extension.upserted",
  "telephony.call_features": "call_feature.upserted",
  "telephony.number_routes": "number_route.upserted",
  "telephony.blocked_callers": "blocked_caller.upserted",
  "telephony.numbers": "number.upserted",
  "telephony.billing": "billing.account.updated",
  "calls_media.legs": "call.leg.ended",
  "calls_media.extensions": "extension.upserted",
  "calls_media.ratings": "call.leg.rated",
  "billing.legs": "call.leg.ended",
} as const;
