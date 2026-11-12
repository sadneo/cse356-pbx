CREATE TYPE "provisioning"."number_kind" AS ENUM('local', 'toll_free');--> statement-breakpoint
CREATE TYPE "provisioning"."number_status" AS ENUM('active', 'release_scheduled', 'released');--> statement-breakpoint
CREATE TABLE "provisioning"."numbers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"e164" text NOT NULL,
	"kind" "provisioning"."number_kind" NOT NULL,
	"status" "provisioning"."number_status" DEFAULT 'active' NOT NULL,
	"didww_did_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "numbers_e164_unreleased_unique" ON "provisioning"."numbers" USING btree ("e164") WHERE "provisioning"."numbers"."status" <> 'released';--> statement-breakpoint
CREATE UNIQUE INDEX "numbers_didww_did_unique" ON "provisioning"."numbers" USING btree ("didww_did_id");--> statement-breakpoint
CREATE INDEX "numbers_business_idx" ON "provisioning"."numbers" USING btree ("business_id");