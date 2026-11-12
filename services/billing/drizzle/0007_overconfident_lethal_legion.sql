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
ALTER TABLE "billing"."usage_legs" ADD COLUMN "payload" jsonb;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "rating_status" text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "rating_error" text;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "next_rating_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "billing"."usage_charges" ADD CONSTRAINT "usage_charges_id_usage_legs_id_fk" FOREIGN KEY ("id") REFERENCES "billing"."usage_legs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."usage_charges" ADD CONSTRAINT "usage_charges_business_id_accounts_business_id_fk" FOREIGN KEY ("business_id") REFERENCES "billing"."accounts"("business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."usage_charges" ADD CONSTRAINT "usage_charges_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "billing"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."usage_periods" ADD CONSTRAINT "usage_periods_business_id_accounts_business_id_fk" FOREIGN KEY ("business_id") REFERENCES "billing"."accounts"("business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."usage_periods" ADD CONSTRAINT "usage_periods_plan_subscription_id_subscription_items_id_fk" FOREIGN KEY ("plan_subscription_id") REFERENCES "billing"."subscription_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "usage_charges_period_idx" ON "billing"."usage_charges" USING btree ("business_id","period_start");--> statement-breakpoint
CREATE INDEX "usage_legs_rating_idx" ON "billing"."usage_legs" USING btree ("rating_status","next_rating_at");