DROP INDEX "calls_media"."assets_business_kind_created_idx";--> statement-breakpoint
DROP INDEX "calls_media"."legs_business_ended_idx";--> statement-breakpoint
DROP INDEX "calls_media"."recordings_business_started_idx";--> statement-breakpoint
DROP INDEX "calls_media"."messages_mailbox_folder_received_idx";--> statement-breakpoint
CREATE INDEX "assets_business_kind_created_idx" ON "calls_media"."audio_assets" USING btree ("business_id","kind","created_at","id") WHERE "calls_media"."audio_assets"."status" = 'ready';--> statement-breakpoint
CREATE INDEX "legs_business_ended_idx" ON "calls_media"."call_legs" USING btree ("business_id","ended_at","id");--> statement-breakpoint
CREATE INDEX "recordings_business_started_idx" ON "calls_media"."call_recordings" USING btree ("business_id","started_at","id") WHERE "calls_media"."call_recordings"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "messages_mailbox_folder_received_idx" ON "calls_media"."voicemail_messages" USING btree ("mailbox_id","folder","received_at","id");