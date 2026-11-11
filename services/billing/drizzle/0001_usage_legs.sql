CREATE TABLE "billing"."usage_legs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"source" text NOT NULL,
	"source_leg_id" text NOT NULL,
	"direction" text NOT NULL,
	"callee" text NOT NULL,
	"did" text,
	"external" boolean NOT NULL,
	"vendor" text,
	"answered_at" timestamp with time zone,
	"ended_at" timestamp with time zone NOT NULL,
	"answered_seconds" integer NOT NULL,
	"outcome" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_leg_source_identity_unique" UNIQUE("source","source_leg_id")
);
--> statement-breakpoint
CREATE INDEX "usage_legs_business_ended_idx" ON "billing"."usage_legs" USING btree ("business_id","ended_at");