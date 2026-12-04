CREATE TABLE "telephony"."billing_accounts" (
	"business_id" uuid PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"past_due_at" timestamp with time zone,
	"recording" boolean DEFAULT false NOT NULL,
	"international" boolean DEFAULT false NOT NULL,
	"timezone" text,
	"revision" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "telephony"."call_features" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"name" text NOT NULL,
	"config" jsonb NOT NULL,
	"revision" integer NOT NULL,
	"deleted" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "telephony"."caller_blocklists" (
	"business_id" uuid PRIMARY KEY NOT NULL,
	"numbers" text[] NOT NULL,
	"revision" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "telephony"."inbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "telephony"."kamailio_cdrs" (
	"id" uuid PRIMARY KEY GENERATED ALWAYS AS (overlay(overlay(md5(length(call_id)::text || ':' || call_id || from_tag) placing '3' from 13) placing '8' from 17)::uuid) STORED NOT NULL,
	"call_id" text NOT NULL,
	"from_tag" text NOT NULL,
	"business_id" uuid NOT NULL,
	"extension_id" uuid,
	"caller" text NOT NULL,
	"callee" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"answered_at" timestamp with time zone,
	"ended_at" timestamp with time zone NOT NULL,
	"sip_code" integer NOT NULL,
	"vendor" text,
	"did" text,
	"session_id" uuid,
	"blocked" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "telephony"."number_routes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"destination" text,
	"revision" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "telephony"."numbers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"e164" text NOT NULL,
	"status" text NOT NULL,
	"release_at" timestamp with time zone,
	"revision" integer NOT NULL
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
	"forward_always" text,
	"forward_busy" text,
	"forward_no_answer" text,
	"simultaneous_numbers" text[] DEFAULT '{}' NOT NULL,
	"deleted" boolean DEFAULT false NOT NULL,
	"revision" integer NOT NULL,
	CONSTRAINT "sip_directory_sip_username_unique" UNIQUE("sip_username")
);
--> statement-breakpoint
CREATE INDEX "numbers_e164_idx" ON "telephony"."numbers" USING btree ("e164");--> statement-breakpoint
CREATE INDEX "outbox_pending_idx" ON "telephony"."outbox" USING btree ("occurred_at","id") WHERE not "telephony"."outbox"."published";--> statement-breakpoint
CREATE UNIQUE INDEX "directory_business_number_unique" ON "telephony"."sip_directory" USING btree ("business_id","number") WHERE NOT "telephony"."sip_directory"."deleted";--> statement-breakpoint
CREATE INDEX "directory_business_idx" ON "telephony"."sip_directory" USING btree ("business_id");--> statement-breakpoint
CREATE INDEX "directory_kamailio_username_idx" ON "telephony"."sip_directory" USING btree (("sip_username"::varchar(64))) WHERE "telephony"."sip_directory"."enabled";--> statement-breakpoint
CREATE INDEX "directory_kamailio_dial_idx" ON "telephony"."sip_directory" USING btree (("business_id"::varchar(36)),("number"::varchar(8))) WHERE "telephony"."sip_directory"."enabled";--> statement-breakpoint
-- Kamailio adapters. db_postgres exposes varchar as the string type required by auth_db.
CREATE VIEW telephony.kamailio_subscriber AS
SELECT sip_username::varchar(64) AS username, sip_ha1::varchar(64) AS ha1,
       business_id::varchar(36) AS business_id, id::varchar(36) AS extension_id,
       number::varchar(8) AS number
FROM telephony.sip_directory
WHERE enabled;
--> statement-breakpoint
-- bridge: FreeSWITCH must bridge the call, to record it or to ring external numbers with it.
CREATE VIEW telephony.kamailio_dial AS
SELECT d.business_id::varchar(36) AS business_id, d.number::varchar(8) AS number,
       d.sip_username::varchar(64) AS username, (d.forward_always IS NOT NULL)::int AS forward_always,
       (coalesce(b.recording, false) OR cardinality(d.simultaneous_numbers) > 0)::int AS bridge
FROM telephony.sip_directory d
LEFT JOIN telephony.billing_accounts b ON b.business_id = d.business_id
WHERE d.enabled;
