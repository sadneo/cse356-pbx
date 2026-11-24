ALTER TYPE "billing"."invoice_kind" ADD VALUE 'top_up';--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD COLUMN "credit_cents" numeric DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."invoices" ADD COLUMN "credit_cents" numeric DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."invoices" ADD COLUMN "usage_deducted_cents" numeric DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "prepaid" boolean DEFAULT false NOT NULL;