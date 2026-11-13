CREATE TABLE "telephony"."kamailio_cdrs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"call_id" text NOT NULL,
	"from_tag" text NOT NULL,
	"business_id" uuid NOT NULL,
	"extension_id" uuid,
	"caller" text NOT NULL,
	"callee" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"answered_at" timestamp with time zone,
	"ended_at" timestamp with time zone NOT NULL,
	"sip_code" integer NOT NULL,
	CONSTRAINT "kamailio_cdrs_dialog_unique" UNIQUE("call_id","from_tag")
);
