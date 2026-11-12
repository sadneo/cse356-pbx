CREATE TABLE "telephony"."cdr_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" text NOT NULL,
	"source_leg_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	CONSTRAINT "cdr_source_leg_unique" UNIQUE("source","source_leg_id")
);
--> statement-breakpoint
CREATE TABLE "telephony"."inbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "telephony"."outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"aggregate_id" uuid NOT NULL,
	"aggregate_version" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "telephony"."sip_directory" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"assigned_user_id" uuid,
	"number" text NOT NULL,
	"display_name" text NOT NULL,
	"sip_username" text NOT NULL,
	"sip_ha1" text NOT NULL,
	"enabled" boolean NOT NULL,
	"revision" integer NOT NULL,
	CONSTRAINT "sip_directory_sip_username_unique" UNIQUE("sip_username"),
	CONSTRAINT "directory_business_number_unique" UNIQUE("business_id","number")
);
--> statement-breakpoint
CREATE INDEX "outbox_pending_idx" ON "telephony"."outbox" USING btree ("occurred_at","id") WHERE not "telephony"."outbox"."published";--> statement-breakpoint
CREATE INDEX "directory_business_idx" ON "telephony"."sip_directory" USING btree ("business_id");