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
	"codec" text DEFAULT 'wav' NOT NULL,
	"transcode_key" text,
	"transcode_started_at" timestamp with time zone,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audio_assets_object_key_unique" UNIQUE("object_key"),
	CONSTRAINT "assets_business_id_unique" UNIQUE("business_id","id")
);
--> statement-breakpoint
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
	"extension_ids" uuid[] DEFAULT '{}' NOT NULL,
	"did" text,
	"external" boolean NOT NULL,
	"vendor" text,
	"started_at" timestamp with time zone NOT NULL,
	"answered_at" timestamp with time zone,
	"ended_at" timestamp with time zone NOT NULL,
	"answered_seconds" integer NOT NULL,
	"outcome" text NOT NULL,
	"cost_cents" numeric,
	"charge_cents" numeric,
	CONSTRAINT "leg_source_identity_unique" UNIQUE("source","source_leg_id")
);
--> statement-breakpoint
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
CREATE TABLE "calls_media"."call_sessions" (
	"id" uuid NOT NULL,
	"business_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone NOT NULL,
	CONSTRAINT "call_sessions_business_id_id_pk" PRIMARY KEY("business_id","id")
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
CREATE TABLE "calls_media"."voicemail_mailboxes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"extension_number" text NOT NULL,
	"display_name" text NOT NULL,
	"assigned_user_id" uuid,
	"greeting_asset_id" uuid,
	"enabled" boolean NOT NULL,
	"revision" integer NOT NULL,
	CONSTRAINT "mailboxes_business_id_unique" UNIQUE("business_id","id")
);
--> statement-breakpoint
CREATE TABLE "calls_media"."voicemail_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"asset_id" uuid,
	"producer_message_id" text NOT NULL,
	"upload_sha256" text NOT NULL,
	"caller" text NOT NULL,
	"session_id" uuid,
	"received_at" timestamp with time zone NOT NULL,
	"folder" text DEFAULT 'new' NOT NULL,
	"heard_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "voicemail_messages_asset_id_unique" UNIQUE("asset_id"),
	CONSTRAINT "voicemail_messages_producer_message_id_unique" UNIQUE("producer_message_id"),
	CONSTRAINT "voicemail_folder_valid" CHECK ("calls_media"."voicemail_messages"."folder" IN ('new', 'saved')),
	CONSTRAINT "voicemail_live_asset" CHECK ("calls_media"."voicemail_messages"."deleted_at" IS NOT NULL OR "calls_media"."voicemail_messages"."asset_id" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "calls_media"."call_legs" ADD CONSTRAINT "call_legs_business_id_session_id_call_sessions_business_id_id_fk" FOREIGN KEY ("business_id","session_id") REFERENCES "calls_media"."call_sessions"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calls_media"."call_recordings" ADD CONSTRAINT "call_recordings_business_id_asset_id_audio_assets_business_id_id_fk" FOREIGN KEY ("business_id","asset_id") REFERENCES "calls_media"."audio_assets"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calls_media"."voicemail_mailboxes" ADD CONSTRAINT "voicemail_mailboxes_business_id_greeting_asset_id_audio_assets_business_id_id_fk" FOREIGN KEY ("business_id","greeting_asset_id") REFERENCES "calls_media"."audio_assets"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calls_media"."voicemail_messages" ADD CONSTRAINT "voicemail_messages_business_id_mailbox_id_voicemail_mailboxes_business_id_id_fk" FOREIGN KEY ("business_id","mailbox_id") REFERENCES "calls_media"."voicemail_mailboxes"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calls_media"."voicemail_messages" ADD CONSTRAINT "voicemail_messages_business_id_asset_id_audio_assets_business_id_id_fk" FOREIGN KEY ("business_id","asset_id") REFERENCES "calls_media"."audio_assets"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assets_business_kind_created_idx" ON "calls_media"."audio_assets" USING btree ("business_id","kind","created_at","id") WHERE "calls_media"."audio_assets"."status" = 'ready';--> statement-breakpoint
CREATE INDEX "assets_sweep_idx" ON "calls_media"."audio_assets" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "assets_transcode_idx" ON "calls_media"."audio_assets" USING btree ("created_at") WHERE "calls_media"."audio_assets"."kind" = 'recording' AND "calls_media"."audio_assets"."codec" = 'wav' AND "calls_media"."audio_assets"."status" = 'ready' AND "calls_media"."audio_assets"."transcode_key" IS NULL;--> statement-breakpoint
CREATE INDEX "assets_transcode_lease_idx" ON "calls_media"."audio_assets" USING btree ("transcode_started_at") WHERE "calls_media"."audio_assets"."transcode_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "legs_business_ended_idx" ON "calls_media"."call_legs" USING btree ("business_id","ended_at","id");--> statement-breakpoint
CREATE INDEX "legs_session_idx" ON "calls_media"."call_legs" USING btree ("business_id","session_id");--> statement-breakpoint
CREATE INDEX "legs_caller_search_idx" ON "calls_media"."call_legs" USING gin ("caller" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "legs_callee_search_idx" ON "calls_media"."call_legs" USING gin ("callee" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "legs_extensions_idx" ON "calls_media"."call_legs" USING gin ("extension_ids");--> statement-breakpoint
CREATE INDEX "recordings_business_started_idx" ON "calls_media"."call_recordings" USING btree ("business_id","started_at","id") WHERE "calls_media"."call_recordings"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "recordings_session_idx" ON "calls_media"."call_recordings" USING btree ("business_id","session_id");--> statement-breakpoint
CREATE INDEX "recordings_expiry_idx" ON "calls_media"."call_recordings" USING btree ("started_at") WHERE "calls_media"."call_recordings"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "outbox_pending_idx" ON "calls_media"."outbox" USING btree ("occurred_at","id") WHERE not "calls_media"."outbox"."published";--> statement-breakpoint
CREATE INDEX "mailboxes_business_idx" ON "calls_media"."voicemail_mailboxes" USING btree ("business_id");--> statement-breakpoint
CREATE INDEX "messages_mailbox_folder_received_idx" ON "calls_media"."voicemail_messages" USING btree ("mailbox_id","folder","received_at","id");