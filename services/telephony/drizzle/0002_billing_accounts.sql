CREATE TABLE "telephony"."billing_accounts" (
	"business_id" uuid PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"past_due_at" timestamp with time zone,
	"revision" integer NOT NULL
);
