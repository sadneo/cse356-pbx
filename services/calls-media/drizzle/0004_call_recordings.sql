CREATE TABLE "calls_media"."call_recordings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"asset_id" uuid,
	"session_id" uuid NOT NULL,
	"source" text,
	"source_leg_id" text,
	"producer_recording_id" text NOT NULL,
	"upload_sha256" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "call_recordings_asset_id_unique" UNIQUE("asset_id"),
	CONSTRAINT "call_recordings_producer_recording_id_unique" UNIQUE("producer_recording_id"),
	CONSTRAINT "recordings_live_asset" CHECK ("calls_media"."call_recordings"."deleted_at" IS NOT NULL OR "calls_media"."call_recordings"."asset_id" IS NOT NULL),
	CONSTRAINT "recordings_source_pair" CHECK (("calls_media"."call_recordings"."source" IS NULL AND "calls_media"."call_recordings"."source_leg_id" IS NULL) OR ("calls_media"."call_recordings"."source" IS NOT NULL AND "calls_media"."call_recordings"."source" IN ('freeswitch', 'kamailio') AND "calls_media"."call_recordings"."source_leg_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "calls_media"."audio_assets" ADD CONSTRAINT "assets_business_id_unique" UNIQUE("business_id","id");--> statement-breakpoint
ALTER TABLE "calls_media"."call_recordings" ADD CONSTRAINT "call_recordings_business_id_asset_id_audio_assets_business_id_id_fk" FOREIGN KEY ("business_id","asset_id") REFERENCES "calls_media"."audio_assets"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recordings_business_started_idx" ON "calls_media"."call_recordings" USING btree ("business_id","started_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "calls_media"."call_recordings"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "recordings_session_idx" ON "calls_media"."call_recordings" USING btree ("business_id","session_id");
