CREATE TABLE "pbx"."call_features" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"name" text NOT NULL,
	"config" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pbx"."caller_blocklists" (
	"business_id" uuid PRIMARY KEY NOT NULL,
	"numbers" text[] NOT NULL,
	"revision" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pbx"."extensions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"assigned_user_id" uuid,
	"number" text NOT NULL,
	"display_name" text NOT NULL,
	"sip_username" text NOT NULL,
	"sip_ha1" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"forward_always" text,
	"forward_busy" text,
	"forward_no_answer" text,
	"simultaneous_numbers" text[] DEFAULT '{}' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "extensions_assigned_user_id_unique" UNIQUE("assigned_user_id"),
	CONSTRAINT "extensions_sip_username_unique" UNIQUE("sip_username"),
	CONSTRAINT "extension_business_number_unique" UNIQUE("business_id","number")
);
--> statement-breakpoint
CREATE TABLE "pbx"."inbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pbx"."number_routes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"destination" text,
	"revision" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pbx"."outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"aggregate_id" uuid NOT NULL,
	"aggregate_version" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE INDEX "call_features_business_idx" ON "pbx"."call_features" USING btree ("business_id");--> statement-breakpoint
CREATE INDEX "extensions_business_idx" ON "pbx"."extensions" USING btree ("business_id");--> statement-breakpoint
CREATE INDEX "number_routes_business_idx" ON "pbx"."number_routes" USING btree ("business_id");--> statement-breakpoint
CREATE INDEX "outbox_pending_idx" ON "pbx"."outbox" USING btree ("occurred_at","id") WHERE not "pbx"."outbox"."published";