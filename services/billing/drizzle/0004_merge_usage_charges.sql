-- A rated leg carries its charge in usage_legs. The lock stops a Billing pod still on the previous
-- release from rating a leg into usage_charges between the copy and the drop.
LOCK TABLE "billing"."usage_charges" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "period_start" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "period_end" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "billable_seconds" integer;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "included_seconds" integer;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "charged_seconds" integer;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "customer_rate_per_minute" numeric;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "vendor_rate_per_minute" numeric;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "cost_cents" numeric;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "charge_cents" numeric;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "invoice_id" uuid;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "rated_at" timestamp with time zone;--> statement-breakpoint
UPDATE "billing"."usage_legs" l SET
	"period_start" = c."period_start",
	"period_end" = c."period_end",
	"kind" = c."kind",
	"billable_seconds" = c."billable_seconds",
	"included_seconds" = c."included_seconds",
	"charged_seconds" = c."charged_seconds",
	"customer_rate_per_minute" = c."customer_rate_per_minute",
	"vendor_rate_per_minute" = c."vendor_rate_per_minute",
	"cost_cents" = c."cost_cents",
	"charge_cents" = c."charge_cents",
	"invoice_id" = c."invoice_id",
	"rated_at" = c."rated_at"
FROM "billing"."usage_charges" c WHERE c."id" = l."id";--> statement-breakpoint
DROP TABLE "billing"."usage_charges";--> statement-breakpoint
DROP INDEX "billing"."usage_legs_rating_idx";--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD CONSTRAINT "usage_legs_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "usage_legs_pending_idx" ON "billing"."usage_legs" USING btree ("next_rating_at","id") WHERE "billing"."usage_legs"."rating_status" = 'pending';--> statement-breakpoint
CREATE INDEX "usage_legs_unbilled_idx" ON "billing"."usage_legs" USING btree ("business_id","ended_at") WHERE "billing"."usage_legs"."rating_status" = 'rated' AND "billing"."usage_legs"."invoice_id" IS NULL;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD CONSTRAINT "usage_legs_rated_charge" CHECK (num_nulls("billing"."usage_legs"."period_start", "billing"."usage_legs"."period_end", "billing"."usage_legs"."kind", "billing"."usage_legs"."billable_seconds", "billing"."usage_legs"."included_seconds", "billing"."usage_legs"."charged_seconds", "billing"."usage_legs"."customer_rate_per_minute", "billing"."usage_legs"."vendor_rate_per_minute", "billing"."usage_legs"."cost_cents", "billing"."usage_legs"."charge_cents", "billing"."usage_legs"."rated_at") = CASE WHEN "billing"."usage_legs"."rating_status" = 'rated' THEN 0 ELSE 11 END);
