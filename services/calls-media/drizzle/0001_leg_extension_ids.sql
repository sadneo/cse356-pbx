ALTER TABLE "calls_media"."call_legs" ADD COLUMN "extension_ids" uuid[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
-- Existing legs keep their one extension; a direct Kamailio call also gets the extension it rang,
-- matched by number among enabled mailboxes (a mailbox id is its extension id).
UPDATE "calls_media"."call_legs" l
SET "extension_ids" = array_remove(ARRAY[l.extension_id, (
  SELECT m.id FROM "calls_media"."voicemail_mailboxes" m
  WHERE l.source = 'kamailio' AND l.direction = 'internal'
    AND m.business_id = l.business_id AND m.extension_number = l.callee AND m.enabled
    AND m.id IS DISTINCT FROM l.extension_id
  LIMIT 1
)], NULL)
WHERE l.extension_id IS NOT NULL OR (l.source = 'kamailio' AND l.direction = 'internal');--> statement-breakpoint
CREATE INDEX "legs_extensions_idx" ON "calls_media"."call_legs" USING gin ("extension_ids");
