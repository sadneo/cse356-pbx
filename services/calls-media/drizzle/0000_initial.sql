CREATE TABLE "calls_media"."call_legs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"business_id" uuid NOT NULL,
	"source" text NOT NULL,
	"source_leg_id" text NOT NULL,
	"direction" text NOT NULL,
	"caller" text NOT NULL,
	"callee" text NOT NULL,
	"extension_id" uuid,
	"did" text,
	"external" boolean NOT NULL,
	"vendor" text,
	"started_at" timestamp with time zone NOT NULL,
	"answered_at" timestamp with time zone,
	"ended_at" timestamp with time zone NOT NULL,
	"answered_seconds" integer NOT NULL,
	"outcome" text NOT NULL,
	"cost_cents" integer,
	"charge_cents" integer,
	CONSTRAINT "leg_source_identity_unique" UNIQUE("source","source_leg_id")
);
--> statement-breakpoint
CREATE TABLE "calls_media"."call_sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "calls_media"."inbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "calls_media"."outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"aggregate_id" uuid NOT NULL,
	"aggregate_version" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "calls_media"."call_legs" ADD CONSTRAINT "call_legs_session_id_call_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "calls_media"."call_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "legs_business_ended_idx" ON "calls_media"."call_legs" USING btree ("business_id","ended_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "legs_session_idx" ON "calls_media"."call_legs" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "legs_caller_search_idx" ON "calls_media"."call_legs" USING gin ("caller" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "legs_callee_search_idx" ON "calls_media"."call_legs" USING gin ("callee" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "outbox_pending_idx" ON "calls_media"."outbox" USING btree ("occurred_at","id") WHERE not "calls_media"."outbox"."published";