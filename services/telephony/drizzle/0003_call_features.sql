CREATE TABLE "telephony"."call_features" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"number" text,
	"name" text NOT NULL,
	"config" jsonb NOT NULL,
	"revision" integer NOT NULL,
	"deleted" boolean DEFAULT false NOT NULL,
	CONSTRAINT "call_feature_business_number_unique" UNIQUE("business_id","number")
);
--> statement-breakpoint
ALTER TABLE "telephony"."sip_directory" ADD COLUMN "forward_always" text;--> statement-breakpoint
ALTER TABLE "telephony"."sip_directory" ADD COLUMN "forward_busy" text;--> statement-breakpoint
ALTER TABLE "telephony"."sip_directory" ADD COLUMN "forward_no_answer" text;--> statement-breakpoint
-- Kamailio's number lookup: extensions carry a SIP username, features route to FreeSWITCH.
CREATE VIEW telephony.kamailio_dial AS
SELECT business_id::varchar(36) AS business_id, number::varchar(8) AS number,
       sip_username::varchar(64) AS username, (forward_always IS NOT NULL)::int AS forward_always,
       (forward_busy IS NOT NULL)::int AS forward_busy,
       (forward_no_answer IS NOT NULL)::int AS forward_no_answer
FROM telephony.sip_directory
WHERE enabled
UNION ALL
SELECT business_id::varchar(36), number::varchar(8), ''::varchar(64), 0, 0, 0
FROM telephony.call_features
WHERE number IS NOT NULL AND NOT deleted;
