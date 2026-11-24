ALTER TABLE "provisioning"."number_orders" ALTER COLUMN "status" SET DATA TYPE text;--> statement-breakpoint
UPDATE "provisioning"."number_orders" SET "status" = 'pending' WHERE "status" = 'pending_payment';--> statement-breakpoint
UPDATE "provisioning"."number_orders" SET "status" = 'provider_failed' WHERE "status" = 'compensated';--> statement-breakpoint
ALTER TABLE "provisioning"."number_orders" ALTER COLUMN "status" SET DEFAULT 'pending'::text;--> statement-breakpoint
DROP TYPE "provisioning"."number_order_status";--> statement-breakpoint
CREATE TYPE "provisioning"."number_order_status" AS ENUM('pending', 'submitting', 'processing', 'routing', 'active', 'provider_failed', 'needs_review');--> statement-breakpoint
ALTER TABLE "provisioning"."number_orders" ALTER COLUMN "status" SET DEFAULT 'pending'::"provisioning"."number_order_status";--> statement-breakpoint
ALTER TABLE "provisioning"."number_orders" ALTER COLUMN "status" SET DATA TYPE "provisioning"."number_order_status" USING "status"::"provisioning"."number_order_status";