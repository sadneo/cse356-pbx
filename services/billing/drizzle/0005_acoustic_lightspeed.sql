CREATE TYPE "billing"."subscription_product" AS ENUM('plan', 'extension', 'international_calling', 'call_recording', 'local_number', 'toll_free_number');--> statement-breakpoint
CREATE TABLE "billing"."subscription_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"product" "billing"."subscription_product" NOT NULL,
	"resource_ref" text NOT NULL,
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
ALTER TABLE "billing"."subscription_items" ADD CONSTRAINT "subscription_items_business_id_accounts_business_id_fk" FOREIGN KEY ("business_id") REFERENCES "billing"."accounts"("business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."subscription_items" ADD CONSTRAINT "subscription_items_initial_invoice_id_invoices_id_fk" FOREIGN KEY ("initial_invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_items_live_resource_unique" ON "billing"."subscription_items" USING btree ("business_id","product","resource_ref") WHERE "billing"."subscription_items"."retired_at" IS NULL;