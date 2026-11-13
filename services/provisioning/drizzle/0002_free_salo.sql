ALTER TYPE "provisioning"."number_order_status" ADD VALUE 'compensated';--> statement-breakpoint
ALTER TYPE "provisioning"."number_order_status" ADD VALUE 'needs_review';--> statement-breakpoint
ALTER TABLE "provisioning"."number_orders" ADD COLUMN "lease_owner" uuid;--> statement-breakpoint
ALTER TABLE "provisioning"."number_orders" ADD COLUMN "lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "provisioning"."number_orders" ADD COLUMN "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE INDEX "number_orders_recovery_idx" ON "provisioning"."number_orders" USING btree ("status", "next_attempt_at");
