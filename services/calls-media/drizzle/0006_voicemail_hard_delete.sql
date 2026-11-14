ALTER TABLE "calls_media"."voicemail_messages" DROP CONSTRAINT "voicemail_folder_valid";--> statement-breakpoint
ALTER TABLE "calls_media"."voicemail_messages" ALTER COLUMN "asset_id" DROP NOT NULL;--> statement-breakpoint
UPDATE "calls_media"."audio_assets" SET "status" = 'deleted', "updated_at" = now() WHERE "id" IN (SELECT "asset_id" FROM "calls_media"."voicemail_messages" WHERE "folder" = 'deleted' OR "deleted_at" IS NOT NULL);--> statement-breakpoint
UPDATE "calls_media"."voicemail_messages" SET "asset_id" = NULL, "deleted_at" = coalesce("deleted_at", now()), "folder" = 'new' WHERE "folder" = 'deleted' OR "deleted_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "calls_media"."voicemail_messages" ADD CONSTRAINT "voicemail_live_asset" CHECK ("calls_media"."voicemail_messages"."deleted_at" IS NOT NULL OR "calls_media"."voicemail_messages"."asset_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "calls_media"."voicemail_messages" ADD CONSTRAINT "voicemail_folder_valid" CHECK ("calls_media"."voicemail_messages"."folder" IN ('new', 'saved'));
