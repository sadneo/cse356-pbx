CREATE TABLE "provisioning"."inbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provisioning"."outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"aggregate_id" uuid NOT NULL,
	"aggregate_version" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "provisioning"."numbers" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE INDEX "outbox_pending_idx" ON "provisioning"."outbox" USING btree ("occurred_at","id") WHERE not "provisioning"."outbox"."published";--> statement-breakpoint
-- Telephony's projection starts from the numbers that already exist.
INSERT INTO "provisioning"."outbox" ("id", "type", "aggregate_id", "aggregate_version", "payload")
SELECT gen_random_uuid(), 'number.upserted', "id", "revision", jsonb_build_object(
  'id', "id", 'businessId', "business_id", 'number', "e164", 'status', "status",
  'releaseAt', to_char("release_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'revision', "revision")
FROM "provisioning"."numbers";
