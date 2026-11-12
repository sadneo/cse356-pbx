CREATE TYPE "billing"."invoice_kind" AS ENUM('signup', 'renewal');--> statement-breakpoint
CREATE TYPE "billing"."invoice_status" AS ENUM('open', 'paid', 'void');--> statement-breakpoint
-- Pending migrations share a transaction; replace the enum so pending is usable in that batch.
ALTER TABLE "billing"."accounts" ALTER COLUMN "status" DROP DEFAULT;--> statement-breakpoint
ALTER TYPE "billing"."account_status" RENAME TO "account_status_old";--> statement-breakpoint
CREATE TYPE "billing"."account_status" AS ENUM('pending', 'active', 'past_due');--> statement-breakpoint
ALTER TABLE "billing"."accounts" ALTER COLUMN "status" TYPE "billing"."account_status"
  USING "status"::text::"billing"."account_status";--> statement-breakpoint
DROP TYPE "billing"."account_status_old";--> statement-breakpoint
CREATE TABLE "billing"."invoice_lines" (
	"invoice_id" uuid NOT NULL,
	"position" integer NOT NULL,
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
	"status" "billing"."invoice_status" NOT NULL,
	"gateway_customer_id" text NOT NULL,
	"setup_intent_id" text NOT NULL,
	"payment_method_id" text NOT NULL,
	"payment_intent_id" text,
	"payment_create_started_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	CONSTRAINT "invoices_payment_intent_id_unique" UNIQUE("payment_intent_id"),
	CONSTRAINT "invoices_period_check" CHECK ("billing"."invoices"."period_end" > "billing"."invoices"."period_start"),
	CONSTRAINT "invoices_total_check" CHECK ("billing"."invoices"."total_cents" >= 0)
);
--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD COLUMN "gateway_customer_id" text;--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD COLUMN "customer_create_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD COLUMN "setup_intent_id" text;--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD COLUMN "setup_intent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD COLUMN "payment_method_id" text;--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD COLUMN "paid_through" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD COLUMN "next_check_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing"."invoice_lines" ADD CONSTRAINT "invoice_lines_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."invoices" ADD CONSTRAINT "invoices_business_id_accounts_business_id_fk" FOREIGN KEY ("business_id") REFERENCES "billing"."accounts"("business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_signup_unique" ON "billing"."invoices" USING btree ("business_id") WHERE "billing"."invoices"."kind" = 'signup' AND "billing"."invoices"."status" <> 'void';--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_renewal_period_unique" ON "billing"."invoices" USING btree ("business_id","period_start") WHERE "billing"."invoices"."kind" = 'renewal' AND "billing"."invoices"."status" <> 'void';--> statement-breakpoint
CREATE INDEX "invoices_open_idx" ON "billing"."invoices" USING btree ("created_at") WHERE "billing"."invoices"."status" = 'open';--> statement-breakpoint
CREATE INDEX "accounts_next_check_idx" ON "billing"."accounts" USING btree ("next_check_at") WHERE "billing"."accounts"."next_check_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD CONSTRAINT "accounts_gateway_customer_id_unique" UNIQUE("gateway_customer_id");--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD CONSTRAINT "accounts_setup_intent_id_unique" UNIQUE("setup_intent_id");
