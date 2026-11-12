import { z } from "zod";
import { type actorSchema, callLegSchema, extensionSnapshotSchema } from "./api.ts";

export type Actor = z.infer<typeof actorSchema>;
export type Role = Actor["role"];
export type ExtensionSnapshot = z.infer<typeof extensionSnapshotSchema>;
export type CallLegEnded = z.infer<typeof callLegSchema>;
export const callLegRatedSchema = z.object({
  usageId: z.uuid(),
  leg: callLegSchema,
  costCents: z.string().regex(/^\d+(\.\d+)?$/),
  chargeCents: z.string().regex(/^\d+(\.\d+)?$/),
});

export const businessCreatedSchema = z.object({
  businessId: z.uuid(),
  timezone: z.string().min(1),
  signedUpAt: z.iso.datetime(),
});

export interface EventPayloads {
  "business.created": z.infer<typeof businessCreatedSchema>;
  "extension.upserted": ExtensionSnapshot;
  "call.leg.ended": CallLegEnded;
  "call.leg.rated": z.infer<typeof callLegRatedSchema>;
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
    z.object({ ...envelope, type: z.literal("business.created"), payload: businessCreatedSchema }),
    z.object({
      ...envelope,
      type: z.literal("extension.upserted"),
      payload: extensionSnapshotSchema,
    }),
    z.object({ ...envelope, type: z.literal("call.leg.ended"), payload: callLegSchema }),
    z.object({ ...envelope, type: z.literal("call.leg.rated"), payload: callLegRatedSchema }),
  ])
  .superRefine((event, context) => {
    if (
      event.type === "business.created" &&
      (event.aggregateId !== event.payload.businessId || event.aggregateVersion !== 1)
    ) {
      context.addIssue({ code: "custom", message: "Business does not match its envelope" });
    }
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
  "billing.businesses": "business.created",
  "telephony.extensions": "extension.upserted",
  "calls_media.legs": "call.leg.ended",
  "calls_media.ratings": "call.leg.rated",
  "billing.legs": "call.leg.ended",
} as const;
