ALTER TABLE "provisioning"."numbers" ADD COLUMN "coverage_end" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "provisioning"."numbers" ADD COLUMN "release_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "provisioning"."numbers" ADD COLUMN "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "provisioning"."numbers" ADD COLUMN "lease_owner" uuid;--> statement-breakpoint
ALTER TABLE "provisioning"."numbers" ADD COLUMN "lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "provisioning"."numbers" ADD COLUMN "last_error" text;--> statement-breakpoint
CREATE INDEX "numbers_lifecycle_idx" ON "provisioning"."numbers" USING btree ("status","next_attempt_at");