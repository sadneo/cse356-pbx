ALTER TABLE "telephony"."sip_directory" DROP CONSTRAINT "directory_business_number_unique";--> statement-breakpoint
ALTER TABLE "telephony"."kamailio_cdrs" ADD COLUMN "vendor" text;--> statement-breakpoint
ALTER TABLE "telephony"."kamailio_cdrs" ADD COLUMN "did" text;--> statement-breakpoint
ALTER TABLE "telephony"."kamailio_cdrs" ADD COLUMN "session_id" uuid;--> statement-breakpoint
ALTER TABLE "telephony"."kamailio_cdrs" ADD COLUMN "blocked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "telephony"."sip_directory" ADD COLUMN "simultaneous_numbers" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "telephony"."sip_directory" ADD COLUMN "deleted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "directory_business_number_unique" ON "telephony"."sip_directory" USING btree ("business_id","number") WHERE NOT "telephony"."sip_directory"."deleted";--> statement-breakpoint
DROP VIEW telephony.kamailio_dial;--> statement-breakpoint
-- bridge: FreeSWITCH must bridge the call, to record it or to ring external numbers with it.
CREATE VIEW telephony.kamailio_dial AS
SELECT d.business_id::varchar(36) AS business_id, d.number::varchar(8) AS number,
       d.sip_username::varchar(64) AS username, (d.forward_always IS NOT NULL)::int AS forward_always,
       (coalesce(b.recording, false) OR cardinality(d.simultaneous_numbers) > 0)::int AS bridge
FROM telephony.sip_directory d
LEFT JOIN telephony.billing_accounts b ON b.business_id = d.business_id
WHERE d.enabled;
