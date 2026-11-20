CREATE TYPE "billing"."account_status" AS ENUM('pending', 'active', 'past_due');--> statement-breakpoint
CREATE TYPE "billing"."compensation_status" AS ENUM('pending', 'completed', 'needs_review');--> statement-breakpoint
CREATE TYPE "billing"."invoice_kind" AS ENUM('signup', 'renewal', 'purchase');--> statement-breakpoint
CREATE TYPE "billing"."invoice_status" AS ENUM('open', 'deferred', 'paid', 'carried_forward', 'credited', 'void');--> statement-breakpoint
CREATE TYPE "billing"."payment_status" AS ENUM('pending', 'requires_action', 'succeeded', 'failed');--> statement-breakpoint
CREATE TYPE "billing"."subscription_product" AS ENUM('plan', 'extension', 'international_calling', 'call_recording', 'local_number', 'toll_free_number');--> statement-breakpoint
CREATE TABLE "billing"."accounts" (
	"business_id" uuid PRIMARY KEY NOT NULL,
	"status" "billing"."account_status" NOT NULL,
	"timezone" text NOT NULL,
	"gateway_customer_id" text,
	"customer_create_started_at" timestamp with time zone,
	"setup_intent_id" text,
	"setup_intent_at" timestamp with time zone,
	"payment_method_id" text,
	"paid_through" timestamp with time zone,
	"next_check_at" timestamp with time zone,
	"signed_up_at" timestamp with time zone,
	"next_billing_at" timestamp with time zone,
	"past_due_at" timestamp with time zone,
	"policy_published" boolean DEFAULT false NOT NULL,
	"recording" boolean DEFAULT false NOT NULL,
	"international" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "accounts_gateway_customer_id_unique" UNIQUE("gateway_customer_id"),
	CONSTRAINT "accounts_setup_intent_id_unique" UNIQUE("setup_intent_id")
);
--> statement-breakpoint
CREATE TABLE "billing"."billing_cycles" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"invoice_id" uuid NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "billing_cycles_invoice_id_unique" UNIQUE("invoice_id"),
	CONSTRAINT "billing_cycles_business_period_unique" UNIQUE("business_id","period_start")
);
--> statement-breakpoint
CREATE TABLE "billing"."compensations" (
	"purchase_id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"invoice_id" uuid,
	"amount_cents" numeric DEFAULT '0' NOT NULL,
	"status" "billing"."compensation_status" DEFAULT 'pending' NOT NULL,
	"refund_id" text,
	"refund_requested_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "compensations_refund_id_unique" UNIQUE("refund_id")
);
--> statement-breakpoint
CREATE TABLE "billing"."inbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing"."invoice_lines" (
	"invoice_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"source_ref" text,
	"source_invoice_id" uuid,
	"description" text NOT NULL,
	"quantity" numeric NOT NULL,
	"unit_price" numeric NOT NULL,
	"amount_cents" numeric NOT NULL,
	CONSTRAINT "invoice_lines_invoice_id_position_pk" PRIMARY KEY("invoice_id","position"),
	CONSTRAINT "invoice_lines_position_check" CHECK ("billing"."invoice_lines"."position" >= 0),
	CONSTRAINT "invoice_lines_quantity_check" CHECK ("billing"."invoice_lines"."quantity" >= 0 AND "billing"."invoice_lines"."quantity" < 'Infinity'::numeric),
	CONSTRAINT "invoice_lines_unit_price_check" CHECK ("billing"."invoice_lines"."unit_price" >= 0 AND "billing"."invoice_lines"."unit_price" < 'Infinity'::numeric),
	CONSTRAINT "invoice_lines_amount_check" CHECK ("billing"."invoice_lines"."amount_cents" >= 0 AND "billing"."invoice_lines"."amount_cents" < 'Infinity'::numeric)
);
--> statement-breakpoint
CREATE TABLE "billing"."invoices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"kind" "billing"."invoice_kind" NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"total_cents" integer NOT NULL,
	"request_hash" text,
	"exact_amount_cents" numeric DEFAULT '0' NOT NULL,
	"credited_amount_cents" numeric DEFAULT '0' NOT NULL,
	"collection_blocked" boolean DEFAULT false NOT NULL,
	"carried_to_invoice_id" uuid,
	"status" "billing"."invoice_status" NOT NULL,
	"gateway_customer_id" text NOT NULL,
	"setup_intent_id" text NOT NULL,
	"payment_method_id" text NOT NULL,
	"payment_intent_id" text,
	"payment_create_started_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	"price_list_version" integer,
	CONSTRAINT "invoices_payment_intent_id_unique" UNIQUE("payment_intent_id"),
	CONSTRAINT "invoices_period_check" CHECK ("billing"."invoices"."period_end" > "billing"."invoices"."period_start"),
	CONSTRAINT "invoices_total_check" CHECK ("billing"."invoices"."total_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "billing"."outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"aggregate_id" uuid NOT NULL,
	"aggregate_version" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing"."payment_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"amount_cents" numeric(8, 0) NOT NULL,
	"status" "billing"."payment_status" DEFAULT 'pending' NOT NULL,
	"customer_id" text NOT NULL,
	"payment_method_id" text NOT NULL,
	"payment_intent_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"authentication_requested_at" timestamp with time zone,
	CONSTRAINT "payment_attempts_payment_intent_id_unique" UNIQUE("payment_intent_id"),
	CONSTRAINT "payment_attempts_invoice_sequence_unique" UNIQUE("invoice_id","sequence")
);
--> statement-breakpoint
CREATE TABLE "billing"."price_lists" (
	"version" integer PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text NOT NULL,
	"prices" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing"."subscription_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"product" "billing"."subscription_product" NOT NULL,
	"resource_ref" text NOT NULL,
	"number_fulfilled_at" timestamp with time zone,
	"quantity" integer NOT NULL,
	"unit_price" numeric NOT NULL,
	"initial_invoice_id" uuid NOT NULL,
	"effective_at" timestamp with time zone NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"renew" boolean DEFAULT true NOT NULL,
	"retired_at" timestamp with time zone,
	"included_extensions" integer,
	"included_us_minutes" integer,
	CONSTRAINT "subscription_items_initial_invoice_id_unique" UNIQUE("initial_invoice_id")
);
--> statement-breakpoint
CREATE TABLE "billing"."subscription_periods" (
	"subscription_id" uuid NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"invoice_id" uuid NOT NULL,
	CONSTRAINT "subscription_periods_subscription_id_period_start_pk" PRIMARY KEY("subscription_id","period_start")
);
--> statement-breakpoint
CREATE TABLE "billing"."usage_charges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"billable_seconds" integer NOT NULL,
	"included_seconds" integer NOT NULL,
	"charged_seconds" integer NOT NULL,
	"customer_rate_per_minute" numeric NOT NULL,
	"vendor_rate_per_minute" numeric NOT NULL,
	"cost_cents" numeric NOT NULL,
	"charge_cents" numeric NOT NULL,
	"invoice_id" uuid,
	"rated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "billing"."usage_legs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"source" text NOT NULL,
	"source_leg_id" text NOT NULL,
	"direction" text NOT NULL,
	"caller" text,
	"callee" text NOT NULL,
	"did" text,
	"external" boolean NOT NULL,
	"vendor" text,
	"started_at" timestamp with time zone,
	"answered_at" timestamp with time zone,
	"ended_at" timestamp with time zone NOT NULL,
	"answered_seconds" integer NOT NULL,
	"outcome" text NOT NULL,
	"payload" jsonb,
	"rating_status" text DEFAULT 'pending' NOT NULL,
	"rating_error" text,
	"next_rating_at" timestamp with time zone DEFAULT now() NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_leg_source_identity_unique" UNIQUE("source","source_leg_id")
);
--> statement-breakpoint
CREATE TABLE "billing"."usage_periods" (
	"business_id" uuid NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"plan_subscription_id" uuid,
	"included_seconds" integer DEFAULT 0 NOT NULL,
	"used_seconds" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "usage_periods_business_id_period_start_pk" PRIMARY KEY("business_id","period_start")
);
--> statement-breakpoint
ALTER TABLE "billing"."billing_cycles" ADD CONSTRAINT "billing_cycles_business_id_accounts_business_id_fk" FOREIGN KEY ("business_id") REFERENCES "billing"."accounts"("business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."billing_cycles" ADD CONSTRAINT "billing_cycles_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."compensations" ADD CONSTRAINT "compensations_business_id_accounts_business_id_fk" FOREIGN KEY ("business_id") REFERENCES "billing"."accounts"("business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."compensations" ADD CONSTRAINT "compensations_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."invoice_lines" ADD CONSTRAINT "invoice_lines_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."invoice_lines" ADD CONSTRAINT "invoice_lines_source_invoice_id_invoices_id_fk" FOREIGN KEY ("source_invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."invoices" ADD CONSTRAINT "invoices_business_id_accounts_business_id_fk" FOREIGN KEY ("business_id") REFERENCES "billing"."accounts"("business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."invoices" ADD CONSTRAINT "invoices_price_list_version_price_lists_version_fk" FOREIGN KEY ("price_list_version") REFERENCES "billing"."price_lists"("version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."payment_attempts" ADD CONSTRAINT "payment_attempts_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."subscription_items" ADD CONSTRAINT "subscription_items_business_id_accounts_business_id_fk" FOREIGN KEY ("business_id") REFERENCES "billing"."accounts"("business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."subscription_items" ADD CONSTRAINT "subscription_items_initial_invoice_id_invoices_id_fk" FOREIGN KEY ("initial_invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."subscription_periods" ADD CONSTRAINT "subscription_periods_subscription_id_subscription_items_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "billing"."subscription_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."subscription_periods" ADD CONSTRAINT "subscription_periods_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."usage_charges" ADD CONSTRAINT "usage_charges_id_usage_legs_id_fk" FOREIGN KEY ("id") REFERENCES "billing"."usage_legs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."usage_charges" ADD CONSTRAINT "usage_charges_business_id_accounts_business_id_fk" FOREIGN KEY ("business_id") REFERENCES "billing"."accounts"("business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."usage_charges" ADD CONSTRAINT "usage_charges_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."usage_periods" ADD CONSTRAINT "usage_periods_business_id_accounts_business_id_fk" FOREIGN KEY ("business_id") REFERENCES "billing"."accounts"("business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."usage_periods" ADD CONSTRAINT "usage_periods_plan_subscription_id_subscription_items_id_fk" FOREIGN KEY ("plan_subscription_id") REFERENCES "billing"."subscription_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "accounts_next_billing_idx" ON "billing"."accounts" USING btree ("next_billing_at") WHERE "billing"."accounts"."next_billing_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "accounts_next_check_idx" ON "billing"."accounts" USING btree ("next_check_at") WHERE "billing"."accounts"."next_check_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "billing_cycles_retry_idx" ON "billing"."billing_cycles" USING btree ("next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_signup_unique" ON "billing"."invoices" USING btree ("business_id") WHERE "billing"."invoices"."kind" = 'signup' AND "billing"."invoices"."status" <> 'void';--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_renewal_period_unique" ON "billing"."invoices" USING btree ("business_id","period_start") WHERE "billing"."invoices"."kind" = 'renewal' AND "billing"."invoices"."status" <> 'void';--> statement-breakpoint
CREATE INDEX "invoices_open_idx" ON "billing"."invoices" USING btree ("created_at") WHERE "billing"."invoices"."status" = 'open';--> statement-breakpoint
CREATE INDEX "outbox_pending_idx" ON "billing"."outbox" USING btree ("occurred_at","id") WHERE not "billing"."outbox"."published";--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_items_live_resource_unique" ON "billing"."subscription_items" USING btree ("business_id","product","resource_ref") WHERE "billing"."subscription_items"."retired_at" IS NULL;--> statement-breakpoint
CREATE INDEX "usage_charges_period_idx" ON "billing"."usage_charges" USING btree ("business_id","period_start");--> statement-breakpoint
CREATE INDEX "usage_legs_business_ended_idx" ON "billing"."usage_legs" USING btree ("business_id","ended_at");--> statement-breakpoint
CREATE INDEX "usage_legs_rating_idx" ON "billing"."usage_legs" USING btree ("rating_status","next_rating_at");--> statement-breakpoint
INSERT INTO "billing"."price_lists" ("version", "created_at", "created_by", "prices") VALUES (1, 'epoch', 'migration', '{"plan":{"price":"8.99","includedExtensions":5,"includedUsMinutes":250},"extension":"1.99","localNumber":"2.37","tollFreeNumber":"3.40","internationalCalling":"2.50","callRecording":"1.99","usage":{"usPerMinute":"0.02","tollFreeInPerMinute":"0.052","intlMultiplier":"3","intlMinimumPerMinute":"0.05"}}');