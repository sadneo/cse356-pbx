DROP TABLE "billing"."compensations" CASCADE;--> statement-breakpoint
DROP TYPE "billing"."compensation_status";--> statement-breakpoint
ALTER TABLE "billing"."invoices" DROP COLUMN "credited_amount_cents";--> statement-breakpoint
ALTER TABLE "billing"."invoices" DROP COLUMN "collection_blocked";--> statement-breakpoint
-- Partial indexes compare status to enum literals, so they are rebuilt around the type swap.
DROP INDEX "billing"."invoices_signup_unique";--> statement-breakpoint
DROP INDEX "billing"."invoices_renewal_period_unique";--> statement-breakpoint
DROP INDEX "billing"."invoices_open_idx";--> statement-breakpoint
ALTER TYPE "billing"."invoice_status" RENAME TO "invoice_status_old";--> statement-breakpoint
CREATE TYPE "billing"."invoice_status" AS ENUM('open', 'deferred', 'paid', 'carried_forward', 'void');--> statement-breakpoint
ALTER TABLE "billing"."invoices" ALTER COLUMN "status" SET DATA TYPE "billing"."invoice_status" USING "status"::text::"billing"."invoice_status";--> statement-breakpoint
DROP TYPE "billing"."invoice_status_old";--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_signup_unique" ON "billing"."invoices" USING btree ("business_id") WHERE "billing"."invoices"."kind" = 'signup' AND "billing"."invoices"."status" <> 'void';--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_renewal_period_unique" ON "billing"."invoices" USING btree ("business_id","period_start") WHERE "billing"."invoices"."kind" = 'renewal' AND "billing"."invoices"."status" <> 'void';--> statement-breakpoint
CREATE INDEX "invoices_open_idx" ON "billing"."invoices" USING btree ("created_at") WHERE "billing"."invoices"."status" = 'open';
