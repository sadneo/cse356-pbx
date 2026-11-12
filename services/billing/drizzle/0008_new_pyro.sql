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
CREATE TABLE "billing"."subscription_periods" (
	"subscription_id" uuid NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"invoice_id" uuid NOT NULL,
	CONSTRAINT "subscription_periods_subscription_id_period_start_pk" PRIMARY KEY("subscription_id","period_start")
);
--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD COLUMN "next_billing_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing"."billing_cycles" ADD CONSTRAINT "billing_cycles_business_id_accounts_business_id_fk" FOREIGN KEY ("business_id") REFERENCES "billing"."accounts"("business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."billing_cycles" ADD CONSTRAINT "billing_cycles_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."subscription_periods" ADD CONSTRAINT "subscription_periods_subscription_id_subscription_items_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "billing"."subscription_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."subscription_periods" ADD CONSTRAINT "subscription_periods_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "billing_cycles_retry_idx" ON "billing"."billing_cycles" USING btree ("next_attempt_at");--> statement-breakpoint
INSERT INTO "billing"."subscription_periods" (subscription_id, period_start, period_end, invoice_id)
SELECT id, period_start, period_end, initial_invoice_id FROM "billing"."subscription_items";--> statement-breakpoint
UPDATE "billing"."accounts" AS account SET next_billing_at = pending.period_end
FROM (SELECT business_id, min(period_end) AS period_end FROM "billing"."subscription_items" WHERE retired_at IS NULL GROUP BY business_id) AS pending
WHERE pending.business_id = account.business_id;
