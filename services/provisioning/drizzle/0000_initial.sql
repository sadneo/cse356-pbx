CREATE TYPE "provisioning"."number_kind" AS ENUM('local', 'toll_free');--> statement-breakpoint
CREATE TYPE "provisioning"."number_order_status" AS ENUM('pending_payment', 'submitting', 'processing', 'routing', 'active', 'provider_failed', 'compensated', 'needs_review');--> statement-breakpoint
CREATE TYPE "provisioning"."number_status" AS ENUM('active', 'release_scheduled', 'released');--> statement-breakpoint
CREATE TABLE "provisioning"."inbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provisioning"."number_orders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"available_did_id" text NOT NULL,
	"e164" text NOT NULL,
	"kind" "provisioning"."number_kind" NOT NULL,
	"sku_id" text NOT NULL,
	"trunk_id" text NOT NULL,
	"status" "provisioning"."number_order_status" DEFAULT 'pending_payment' NOT NULL,
	"billing_invoice_id" uuid,
	"coverage_end" timestamp with time zone,
	"didww_order_id" text,
	"didww_did_id" text,
	"last_error" text,
	"closed_at" timestamp with time zone,
	"lease_owner" uuid,
	"lease_until" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "number_orders_didww_order_id_unique" UNIQUE("didww_order_id"),
	CONSTRAINT "number_orders_didww_did_id_unique" UNIQUE("didww_did_id")
);
--> statement-breakpoint
CREATE TABLE "provisioning"."numbers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"e164" text NOT NULL,
	"kind" "provisioning"."number_kind" NOT NULL,
	"status" "provisioning"."number_status" DEFAULT 'active' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"didww_did_id" text NOT NULL,
	"order_id" uuid,
	"coverage_end" timestamp with time zone,
	"release_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" uuid,
	"lease_until" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "numbers_order_id_unique" UNIQUE("order_id")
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
ALTER TABLE "provisioning"."numbers" ADD CONSTRAINT "numbers_order_id_number_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "provisioning"."number_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "number_orders_live_number_unique" ON "provisioning"."number_orders" USING btree ("e164") WHERE "provisioning"."number_orders"."closed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "number_orders_business_idx" ON "provisioning"."number_orders" USING btree ("business_id");--> statement-breakpoint
CREATE INDEX "number_orders_recovery_idx" ON "provisioning"."number_orders" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "numbers_e164_unreleased_unique" ON "provisioning"."numbers" USING btree ("e164") WHERE "provisioning"."numbers"."status" <> 'released';--> statement-breakpoint
CREATE UNIQUE INDEX "numbers_didww_did_unique" ON "provisioning"."numbers" USING btree ("didww_did_id");--> statement-breakpoint
CREATE INDEX "numbers_business_idx" ON "provisioning"."numbers" USING btree ("business_id");--> statement-breakpoint
CREATE INDEX "numbers_lifecycle_idx" ON "provisioning"."numbers" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "outbox_pending_idx" ON "provisioning"."outbox" USING btree ("occurred_at","id") WHERE not "provisioning"."outbox"."published";