CREATE TYPE "billing"."compensation_status" AS ENUM('pending', 'completed', 'needs_review');--> statement-breakpoint
CREATE TYPE "billing"."payment_status" AS ENUM('pending', 'requires_action', 'succeeded', 'failed');--> statement-breakpoint
CREATE TYPE "billing"."subscription_product" AS ENUM('plan', 'extension', 'international_calling', 'call_recording', 'local_number', 'toll_free_number');--> statement-breakpoint
ALTER TYPE "billing"."invoice_kind" ADD VALUE 'purchase';--> statement-breakpoint
ALTER TYPE "billing"."invoice_status" ADD VALUE 'deferred' BEFORE 'paid';--> statement-breakpoint
ALTER TYPE "billing"."invoice_status" ADD VALUE 'carried_forward' BEFORE 'void';--> statement-breakpoint
ALTER TYPE "billing"."invoice_status" ADD VALUE 'credited' BEFORE 'void';--> statement-breakpoint
CREATE TABLE "billing"."billing_cycles" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"invoice_id" uuid NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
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
	CONSTRAINT "payment_attempts_payment_intent_id_unique" UNIQUE("payment_intent_id"),
	CONSTRAINT "payment_attempts_invoice_sequence_unique" UNIQUE("invoice_id","sequence")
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
ALTER TABLE "billing"."accounts" ADD COLUMN "signed_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD COLUMN "next_billing_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD COLUMN "past_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD COLUMN "policy_published" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."invoice_lines" ADD COLUMN "source_ref" text;--> statement-breakpoint
ALTER TABLE "billing"."invoice_lines" ADD COLUMN "source_invoice_id" uuid;--> statement-breakpoint
ALTER TABLE "billing"."invoices" ADD COLUMN "request_hash" text;--> statement-breakpoint
ALTER TABLE "billing"."invoices" ADD COLUMN "exact_amount_cents" numeric DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."invoices" ADD COLUMN "credited_amount_cents" numeric DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."invoices" ADD COLUMN "collection_blocked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."invoices" ADD COLUMN "carried_to_invoice_id" uuid;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "payload" jsonb;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "rating_status" text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "rating_error" text;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "next_rating_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."billing_cycles" ADD CONSTRAINT "billing_cycles_business_id_accounts_business_id_fk" FOREIGN KEY ("business_id") REFERENCES "billing"."accounts"("business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."billing_cycles" ADD CONSTRAINT "billing_cycles_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."compensations" ADD CONSTRAINT "compensations_business_id_accounts_business_id_fk" FOREIGN KEY ("business_id") REFERENCES "billing"."accounts"("business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."compensations" ADD CONSTRAINT "compensations_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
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
CREATE INDEX "billing_cycles_retry_idx" ON "billing"."billing_cycles" USING btree ("next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_items_live_resource_unique" ON "billing"."subscription_items" USING btree ("business_id","product","resource_ref") WHERE "billing"."subscription_items"."retired_at" IS NULL;--> statement-breakpoint
CREATE INDEX "usage_charges_period_idx" ON "billing"."usage_charges" USING btree ("business_id","period_start");--> statement-breakpoint
ALTER TABLE "billing"."invoice_lines" ADD CONSTRAINT "invoice_lines_source_invoice_id_invoices_id_fk" FOREIGN KEY ("source_invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "usage_legs_rating_idx" ON "billing"."usage_legs" USING btree ("rating_status","next_rating_at");
--> statement-breakpoint
UPDATE billing.invoices SET exact_amount_cents = total_cents;
--> statement-breakpoint
UPDATE billing.accounts AS a
SET signed_up_at = i.created_at,
    next_billing_at = a.paid_through
FROM billing.invoices AS i
WHERE i.business_id = a.business_id AND i.kind = 'signup' AND i.status = 'paid';
--> statement-breakpoint
INSERT INTO billing.subscription_items
  (id, business_id, product, resource_ref, quantity, unit_price, initial_invoice_id,
   effective_at, period_start, period_end, included_extensions, included_us_minutes)
SELECT i.id, i.business_id, 'plan', 'plan', 1, l.unit_price, i.id,
       i.created_at, i.period_start, i.period_end, 2, 500
FROM billing.invoices AS i
JOIN billing.invoice_lines AS l ON l.invoice_id = i.id AND l.position = 0
WHERE i.kind = 'signup' AND i.status = 'paid';
--> statement-breakpoint
INSERT INTO billing.subscription_periods (subscription_id, period_start, period_end, invoice_id)
SELECT s.id, i.period_start, i.period_end, i.id
FROM billing.subscription_items AS s
JOIN billing.invoices AS i ON i.business_id = s.business_id
WHERE i.status = 'paid' AND i.kind IN ('signup', 'renewal');
--> statement-breakpoint
UPDATE billing.subscription_items AS s
SET period_start = i.period_start, period_end = i.period_end
FROM (
  SELECT DISTINCT ON (business_id) business_id, period_start, period_end
  FROM billing.invoices WHERE status = 'paid' AND kind IN ('signup', 'renewal')
  ORDER BY business_id, period_end DESC
) AS i WHERE i.business_id = s.business_id;
--> statement-breakpoint
UPDATE billing.usage_legs SET payload = jsonb_build_object(
  'businessId', business_id, 'sessionId', session_id, 'source', source, 'sourceLegId', source_leg_id,
  'direction', direction, 'caller', caller, 'callee', callee, 'did', did, 'external', external,
  'extensionId', NULL, 'vendor', vendor,
  'startedAt', to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'answeredAt', to_char(answered_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'endedAt', to_char(ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'answeredSeconds', answered_seconds, 'outcome', outcome
) WHERE caller IS NOT NULL AND started_at IS NOT NULL;
--> statement-breakpoint
UPDATE billing.usage_legs SET rating_status = 'needs_review',
  rating_error = 'Historical call lacks caller or start time' WHERE payload IS NULL;
