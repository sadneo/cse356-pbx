CREATE TYPE "provisioning"."number_order_status" AS ENUM('pending_payment', 'submitting', 'processing', 'routing', 'active', 'provider_failed');--> statement-breakpoint
CREATE TABLE "provisioning"."number_orders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"available_did_id" text NOT NULL,
	"e164" text NOT NULL,
	"kind" "provisioning"."number_kind" NOT NULL,
	"sku_id" text NOT NULL,
	"trunk_id" text NOT NULL,
	"status" "provisioning"."number_order_status" DEFAULT 'pending_payment' NOT NULL,
	"billing_invoice_id" uuid,
	"coverage_end" timestamp with time zone,
	"didww_order_id" text,
	"didww_did_id" text,
	"last_error" text,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "number_orders_didww_order_id_unique" UNIQUE("didww_order_id"),
	CONSTRAINT "number_orders_didww_did_id_unique" UNIQUE("didww_did_id")
);
--> statement-breakpoint
ALTER TABLE "provisioning"."numbers" ADD COLUMN "order_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "number_orders_live_number_unique" ON "provisioning"."number_orders" USING btree ("e164") WHERE "provisioning"."number_orders"."closed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "number_orders_business_idx" ON "provisioning"."number_orders" USING btree ("business_id");--> statement-breakpoint
ALTER TABLE "provisioning"."numbers" ADD CONSTRAINT "numbers_order_id_number_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "provisioning"."number_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provisioning"."numbers" ADD CONSTRAINT "numbers_order_id_unique" UNIQUE("order_id");