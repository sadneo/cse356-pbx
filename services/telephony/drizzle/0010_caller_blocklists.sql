CREATE TABLE "telephony"."caller_blocklists" (
	"business_id" uuid PRIMARY KEY NOT NULL,
	"numbers" text[] NOT NULL,
	"revision" integer NOT NULL
);
