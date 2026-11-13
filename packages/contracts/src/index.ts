import { z } from "zod";
import { type actorSchema, callLegSchema, extensionSnapshotSchema } from "./api.ts";

export type Actor = z.infer<typeof actorSchema>;
export type Role = Actor["role"];
export type ExtensionSnapshot = z.infer<typeof extensionSnapshotSchema>;
export type CallLegEnded = z.infer<typeof callLegSchema>;

export interface EventPayloads {
  "extension.upserted": ExtensionSnapshot;
  "call.leg.ended": CallLegEnded;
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
  ])
  .superRefine((event, context) => {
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
  });

export type Event = z.infer<typeof eventSchema>;

// Declare durable queues before publishers start, including when consumers are not yet deployed.
export const subscriptions = {
  "telephony.extensions": "extension.upserted",
  "calls_media.legs": "call.leg.ended",
  "calls_media.extensions": "extension.upserted",
  "billing.legs": "call.leg.ended",
} as const;
