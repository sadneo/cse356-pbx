import { z } from "zod";
import { type actorSchema, callLegSchema, extensionSnapshotSchema } from "./api.ts";

export type Actor = z.infer<typeof actorSchema>;
export type Role = Actor["role"];
export type ExtensionSnapshot = z.infer<typeof extensionSnapshotSchema>;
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
  // End of the latest paid period of each add-on; telephony compares it with the call time.
  addOns: z
    .object({
      callRecording: z.iso.datetime().nullable(),
      internationalCalling: z.iso.datetime().nullable(),
    })
    .default({ callRecording: null, internationalCalling: null }),
  revision: z.int().positive(),
});

export interface EventPayloads {
  "extension.upserted": ExtensionSnapshot;
  "call.leg.ended": CallLegEnded;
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
      event.type === "extension.upserted" &&
      (event.aggregateId !== event.payload.id || event.aggregateVersion !== event.payload.revision)
    ) {
      context.addIssue({
        code: "custom",
        message: "Extension snapshot does not match its envelope",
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
  "telephony.billing": "billing.account.updated",
  "calls_media.legs": "call.leg.ended",
  "calls_media.extensions": "extension.upserted",
  "calls_media.ratings": "call.leg.rated",
  "billing.legs": "call.leg.ended",
} as const;
