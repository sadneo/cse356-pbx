-- Telephony's projections of PBX configuration become the configuration itself. Deleted rows
-- (tombstones) go away; a business with a deleted extension is recorded as a possible departure.
CREATE TABLE "telephony"."departures" (
	"business_id" uuid PRIMARY KEY NOT NULL
);
--> statement-breakpoint
INSERT INTO "telephony"."departures" SELECT DISTINCT "business_id" FROM "telephony"."sip_directory" WHERE "deleted";--> statement-breakpoint
DELETE FROM "telephony"."sip_directory" WHERE "deleted";--> statement-breakpoint
DELETE FROM "telephony"."call_features" WHERE "deleted";--> statement-breakpoint
DROP INDEX "telephony"."directory_business_number_unique";--> statement-breakpoint
DROP INDEX "telephony"."directory_business_idx";--> statement-breakpoint
ALTER TABLE "telephony"."sip_directory" RENAME TO "extensions";--> statement-breakpoint
ALTER TABLE "telephony"."extensions" RENAME CONSTRAINT "sip_directory_pkey" TO "extensions_pkey";--> statement-breakpoint
ALTER TABLE "telephony"."extensions" RENAME CONSTRAINT "sip_directory_sip_username_unique" TO "extensions_sip_username_unique";--> statement-breakpoint
ALTER INDEX "telephony"."directory_kamailio_username_idx" RENAME TO "extensions_kamailio_username_idx";--> statement-breakpoint
ALTER INDEX "telephony"."directory_kamailio_dial_idx" RENAME TO "extensions_kamailio_dial_idx";--> statement-breakpoint
ALTER TABLE "telephony"."call_features" ALTER COLUMN "id" SET DEFAULT gen_random_uuid();--> statement-breakpoint
ALTER TABLE "telephony"."call_features" ALTER COLUMN "revision" SET DEFAULT 1;--> statement-breakpoint
ALTER TABLE "telephony"."number_routes" ALTER COLUMN "revision" SET DEFAULT 1;--> statement-breakpoint
ALTER TABLE "telephony"."extensions" ALTER COLUMN "id" SET DEFAULT gen_random_uuid();--> statement-breakpoint
ALTER TABLE "telephony"."extensions" ALTER COLUMN "enabled" SET DEFAULT true;--> statement-breakpoint
ALTER TABLE "telephony"."extensions" ALTER COLUMN "revision" SET DEFAULT 1;--> statement-breakpoint
CREATE INDEX "call_features_business_idx" ON "telephony"."call_features" USING btree ("business_id");--> statement-breakpoint
CREATE INDEX "number_routes_business_idx" ON "telephony"."number_routes" USING btree ("business_id");--> statement-breakpoint
CREATE INDEX "extensions_business_idx" ON "telephony"."extensions" USING btree ("business_id");--> statement-breakpoint
ALTER TABLE "telephony"."call_features" DROP COLUMN "deleted";--> statement-breakpoint
ALTER TABLE "telephony"."extensions" DROP COLUMN "deleted";--> statement-breakpoint
ALTER TABLE "telephony"."extensions" ADD CONSTRAINT "extensions_assigned_user_id_unique" UNIQUE("assigned_user_id");--> statement-breakpoint
ALTER TABLE "telephony"."extensions" ADD CONSTRAINT "extension_business_number_unique" UNIQUE("business_id","number");
