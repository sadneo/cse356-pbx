CREATE TYPE "public"."invoice_line_kind" AS ENUM('plan', 'extension', 'number', 'addon', 'usage', 'credit');--> statement-breakpoint
CREATE TYPE "public"."invoice_status" AS ENUM('draft', 'open', 'paid', 'past_due', 'void');--> statement-breakpoint
CREATE TYPE "public"."pstn_vendor" AS ENUM('us', 'intl');--> statement-breakpoint
CREATE TYPE "public"."call_direction" AS ENUM('incoming', 'outgoing', 'internal');--> statement-breakpoint
CREATE TYPE "public"."call_outcome" AS ENUM('answered', 'busy', 'no_answer', 'failed', 'blocked');--> statement-breakpoint
CREATE TYPE "public"."call_vendor" AS ENUM('us', 'intl');--> statement-breakpoint
CREATE TYPE "public"."voicemail_folder" AS ENUM('new', 'saved');--> statement-breakpoint
CREATE TYPE "public"."forward_mode" AS ENUM('none', 'always', 'busy', 'no_answer');--> statement-breakpoint
CREATE TYPE "public"."forward_target_kind" AS ENUM('extension', 'external');--> statement-breakpoint
CREATE TYPE "public"."number_kind" AS ENUM('local', 'toll_free');--> statement-breakpoint
CREATE TYPE "public"."number_source" AS ENUM('dev', 'didww');--> statement-breakpoint
CREATE TYPE "public"."ticket_status" AS ENUM('open', 'closed');--> statement-breakpoint
CREATE TYPE "public"."account_status" AS ENUM('active', 'past_due');--> statement-breakpoint
CREATE TABLE "billing_periods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"plan_id" uuid,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"invoiced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_periods_tenant_start_unique" UNIQUE("tenant_id","starts_at")
);
--> statement-breakpoint
CREATE TABLE "invoice_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"kind" "invoice_line_kind" NOT NULL,
	"description" text NOT NULL,
	"quantity" integer DEFAULT 1 NOT NULL,
	"amount_cents" integer NOT NULL,
	"call_log_id" uuid
);
--> statement-breakpoint
CREATE TABLE "invoices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"period_id" uuid,
	"status" "invoice_status" DEFAULT 'open' NOT NULL,
	"subtotal_cents" integer DEFAULT 0 NOT NULL,
	"total_cents" integer DEFAULT 0 NOT NULL,
	"stripe_payment_intent_id" text,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment_methods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"stripe_payment_method_id" text NOT NULL,
	"brand" text DEFAULT 'unknown' NOT NULL,
	"last4" text DEFAULT '' NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_methods_stripe_payment_method_id_unique" UNIQUE("stripe_payment_method_id")
);
--> statement-breakpoint
CREATE TABLE "pstn_rates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"vendor" "pstn_vendor" NOT NULL,
	"prefix" text NOT NULL,
	"rate_per_minute" numeric(12, 6) NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pstn_rates_vendor_prefix_unique" UNIQUE("vendor","prefix")
);
--> statement-breakpoint
CREATE TABLE "plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"fee_cents" integer NOT NULL,
	"included_extensions" integer NOT NULL,
	"included_us_minutes" integer NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "price_catalog" (
	"id" text PRIMARY KEY DEFAULT 'default' NOT NULL,
	"extra_extension_cents" integer NOT NULL,
	"local_number_cents" integer NOT NULL,
	"toll_free_number_cents" integer NOT NULL,
	"international_addon_cents" integer NOT NULL,
	"recording_addon_cents" integer NOT NULL,
	"us_overage_per_minute_cents" integer NOT NULL,
	"incoming_toll_free_per_minute_cents" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
INSERT INTO "price_catalog" (
	"id", "extra_extension_cents", "local_number_cents", "toll_free_number_cents",
	"international_addon_cents", "recording_addon_cents",
	"us_overage_per_minute_cents", "incoming_toll_free_per_minute_cents"
) VALUES ('default', 1000, 300, 325, 400, 400, 5, 5);--> statement-breakpoint
INSERT INTO "plans" ("name", "fee_cents", "included_extensions", "included_us_minutes", "is_default")
VALUES ('Starter', 1000, 2, 100, true);
--> statement-breakpoint
CREATE TABLE "extension_ring_numbers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"extension_id" uuid NOT NULL,
	"e164" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "extension_ring_numbers_unique" UNIQUE("extension_id","e164")
);
--> statement-breakpoint
CREATE TABLE "call_recordings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"call_log_id" uuid,
	"object_key" text NOT NULL,
	"duration_sec" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "call_recordings_object_key_unique" UNIQUE("object_key")
);
--> statement-breakpoint
CREATE TABLE "api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"prefix" text NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_keys_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "caller_blocklist" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"caller_e164" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "caller_blocklist_tenant_number_unique" UNIQUE("tenant_id","caller_e164")
);
--> statement-breakpoint
CREATE TABLE "tickets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"opened_by" uuid,
	"subject" text NOT NULL,
	"description" text NOT NULL,
	"status" "ticket_status" DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "call_logs" ADD COLUMN "direction" "call_direction";--> statement-breakpoint
ALTER TABLE "call_logs" ADD COLUMN "did_number" text;--> statement-breakpoint
ALTER TABLE "call_logs" ADD COLUMN "extension_number" text;--> statement-breakpoint
ALTER TABLE "call_logs" ADD COLUMN "billable_sec" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "call_logs" ADD COLUMN "outcome" "call_outcome";--> statement-breakpoint
ALTER TABLE "call_logs" ADD COLUMN "vendor" "call_vendor";--> statement-breakpoint
ALTER TABLE "call_logs" ADD COLUMN "cost_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "call_logs" ADD COLUMN "charge_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "voicemails" ADD COLUMN "folder" "voicemail_folder" DEFAULT 'new' NOT NULL;--> statement-breakpoint
ALTER TABLE "voicemails" ADD COLUMN "extension_id" uuid;--> statement-breakpoint
ALTER TABLE "extensions" ADD COLUMN "sip_username" text;--> statement-breakpoint
UPDATE "extensions" AS e SET "sip_username" = t.slug || '-' || e.number FROM "tenants" AS t WHERE t.id = e.tenant_id AND e.sip_username IS NULL;--> statement-breakpoint
ALTER TABLE "extensions" ALTER COLUMN "sip_username" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "extensions" ADD COLUMN "voicemail_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "extensions" ADD COLUMN "forward_mode" "forward_mode" DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "extensions" ADD COLUMN "forward_target_kind" "forward_target_kind";--> statement-breakpoint
ALTER TABLE "extensions" ADD COLUMN "forward_target" text;--> statement-breakpoint
ALTER TABLE "phone_numbers" ADD COLUMN "kind" "number_kind" DEFAULT 'local' NOT NULL;--> statement-breakpoint
ALTER TABLE "phone_numbers" ADD COLUMN "source" "number_source" DEFAULT 'dev' NOT NULL;--> statement-breakpoint
ALTER TABLE "phone_numbers" ADD COLUMN "didww_did_id" text;--> statement-breakpoint
ALTER TABLE "phone_numbers" ADD COLUMN "didww_order_id" text;--> statement-breakpoint
ALTER TABLE "phone_numbers" ADD COLUMN "paid_through" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "phone_numbers" ADD COLUMN "released_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "status" "account_status" DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "plan_id" uuid;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "stripe_customer_id" text;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "international_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "recording_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "extra_extension_slots" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_periods" ADD CONSTRAINT "billing_periods_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_periods" ADD CONSTRAINT "billing_periods_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_call_log_id_call_logs_id_fk" FOREIGN KEY ("call_log_id") REFERENCES "public"."call_logs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_period_id_billing_periods_id_fk" FOREIGN KEY ("period_id") REFERENCES "public"."billing_periods"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_methods" ADD CONSTRAINT "payment_methods_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extension_ring_numbers" ADD CONSTRAINT "extension_ring_numbers_extension_id_extensions_id_fk" FOREIGN KEY ("extension_id") REFERENCES "public"."extensions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_recordings" ADD CONSTRAINT "call_recordings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call_recordings" ADD CONSTRAINT "call_recordings_call_log_id_call_logs_id_fk" FOREIGN KEY ("call_log_id") REFERENCES "public"."call_logs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "caller_blocklist" ADD CONSTRAINT "caller_blocklist_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_opened_by_users_id_fk" FOREIGN KEY ("opened_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "billing_periods_tenant_idx" ON "billing_periods" USING btree ("tenant_id","ends_at");--> statement-breakpoint
CREATE INDEX "invoice_lines_invoice_idx" ON "invoice_lines" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "invoices_tenant_created_idx" ON "invoices" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "invoices_tenant_status_idx" ON "invoices" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "payment_methods_tenant_idx" ON "payment_methods" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "extension_ring_numbers_extension_idx" ON "extension_ring_numbers" USING btree ("extension_id");--> statement-breakpoint
CREATE INDEX "call_recordings_tenant_idx" ON "call_recordings" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "call_recordings_call_log_idx" ON "call_recordings" USING btree ("call_log_id");--> statement-breakpoint
CREATE INDEX "api_keys_tenant_idx" ON "api_keys" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "caller_blocklist_tenant_idx" ON "caller_blocklist" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "tickets_tenant_created_idx" ON "tickets" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "tickets_status_idx" ON "tickets" USING btree ("status","created_at");--> statement-breakpoint
ALTER TABLE "voicemails" ADD CONSTRAINT "voicemails_extension_id_extensions_id_fk" FOREIGN KEY ("extension_id") REFERENCES "public"."extensions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "call_logs_tenant_direction_idx" ON "call_logs" USING btree ("tenant_id","direction","started_at");--> statement-breakpoint
CREATE INDEX "call_logs_tenant_outcome_idx" ON "call_logs" USING btree ("tenant_id","outcome","started_at");--> statement-breakpoint
CREATE INDEX "call_logs_caller_idx" ON "call_logs" USING btree ("caller_number");--> statement-breakpoint
CREATE INDEX "call_logs_callee_idx" ON "call_logs" USING btree ("callee_number");--> statement-breakpoint
ALTER TABLE "extensions" ADD CONSTRAINT "extensions_sip_username_unique" UNIQUE("sip_username");