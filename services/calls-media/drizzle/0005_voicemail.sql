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
	"asset_id" uuid NOT NULL,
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
	CONSTRAINT "voicemail_folder_valid" CHECK ("calls_media"."voicemail_messages"."folder" IN ('new', 'saved', 'deleted'))
);
--> statement-breakpoint
ALTER TABLE "calls_media"."voicemail_mailboxes" ADD CONSTRAINT "voicemail_mailboxes_business_id_greeting_asset_id_audio_assets_business_id_id_fk" FOREIGN KEY ("business_id","greeting_asset_id") REFERENCES "calls_media"."audio_assets"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calls_media"."voicemail_messages" ADD CONSTRAINT "voicemail_messages_business_id_mailbox_id_voicemail_mailboxes_business_id_id_fk" FOREIGN KEY ("business_id","mailbox_id") REFERENCES "calls_media"."voicemail_mailboxes"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calls_media"."voicemail_messages" ADD CONSTRAINT "voicemail_messages_business_id_asset_id_audio_assets_business_id_id_fk" FOREIGN KEY ("business_id","asset_id") REFERENCES "calls_media"."audio_assets"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mailboxes_business_idx" ON "calls_media"."voicemail_mailboxes" USING btree ("business_id");--> statement-breakpoint
CREATE INDEX "messages_mailbox_folder_received_idx" ON "calls_media"."voicemail_messages" USING btree ("mailbox_id","folder","received_at" DESC NULLS LAST,"id" DESC NULLS LAST);