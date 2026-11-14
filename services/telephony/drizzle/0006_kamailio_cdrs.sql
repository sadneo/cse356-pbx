CREATE TABLE "telephony"."kamailio_cdrs" (
	"id" uuid PRIMARY KEY GENERATED ALWAYS AS (overlay(overlay(md5(length(call_id)::text || ':' || call_id || from_tag) placing '3' from 13) placing '8' from 17)::uuid) STORED NOT NULL,
	"call_id" text NOT NULL,
	"from_tag" text NOT NULL,
	"business_id" uuid NOT NULL,
	"extension_id" uuid,
	"caller" text NOT NULL,
	"callee" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"answered_at" timestamp with time zone,
	"ended_at" timestamp with time zone NOT NULL,
	"sip_code" integer NOT NULL
);
