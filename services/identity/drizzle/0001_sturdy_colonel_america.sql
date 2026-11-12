CREATE TABLE "identity"."outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"aggregate_id" uuid NOT NULL,
	"aggregate_version" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE INDEX "outbox_pending_idx" ON "identity"."outbox" USING btree ("occurred_at","id") WHERE not "identity"."outbox"."published";
--> statement-breakpoint
INSERT INTO "identity"."outbox" ("id", "type", "aggregate_id", "aggregate_version", "payload")
SELECT "id", 'business.created', "id", 1,
  jsonb_build_object(
    'businessId', "id",
    'timezone', "timezone",
    'signedUpAt', to_char("created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  )
FROM "identity"."businesses";
