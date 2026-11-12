CREATE TYPE "billing"."compensation_status" AS ENUM('pending', 'completed', 'needs_review');--> statement-breakpoint
ALTER TYPE "billing"."invoice_status" ADD VALUE 'credited';--> statement-breakpoint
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
ALTER TABLE "billing"."invoices" ADD COLUMN "credited_amount_cents" numeric DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."invoices" ADD COLUMN "collection_blocked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."payment_attempts" ADD COLUMN "amount_cents" numeric(8, 0);--> statement-breakpoint
UPDATE "billing"."payment_attempts" AS attempt SET "amount_cents" = invoice."amount_cents" FROM "billing"."invoices" AS invoice WHERE invoice."id" = attempt."invoice_id";--> statement-breakpoint
ALTER TABLE "billing"."payment_attempts" ALTER COLUMN "amount_cents" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."compensations" ADD CONSTRAINT "compensations_business_id_accounts_business_id_fk" FOREIGN KEY ("business_id") REFERENCES "billing"."accounts"("business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."compensations" ADD CONSTRAINT "compensations_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;
