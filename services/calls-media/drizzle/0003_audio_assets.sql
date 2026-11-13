CREATE TABLE "calls_media"."audio_assets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"name" text,
	"object_key" text NOT NULL,
	"byte_size" integer NOT NULL,
	"duration_ms" integer NOT NULL,
	"sha256" text NOT NULL,
	"status" text NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audio_assets_object_key_unique" UNIQUE("object_key")
);
--> statement-breakpoint
CREATE INDEX "assets_business_kind_created_idx" ON "calls_media"."audio_assets" USING btree ("business_id","kind","created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "calls_media"."audio_assets"."status" = 'ready';--> statement-breakpoint
CREATE INDEX "assets_sweep_idx" ON "calls_media"."audio_assets" USING btree ("status","updated_at");