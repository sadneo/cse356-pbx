ALTER TABLE "billing"."usage_legs" ADD COLUMN "caller" text;--> statement-breakpoint
ALTER TABLE "billing"."usage_legs" ADD COLUMN "started_at" timestamp with time zone;