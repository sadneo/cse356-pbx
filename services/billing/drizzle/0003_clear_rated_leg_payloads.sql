-- Rated legs keep no event payload; rating reads it only while the leg is pending.
UPDATE "billing"."usage_legs" SET "payload" = NULL WHERE "rating_status" = 'rated' AND "payload" IS NOT NULL;
