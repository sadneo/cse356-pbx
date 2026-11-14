CREATE TABLE "telephony"."number_routes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"destination" text,
	"revision" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "telephony"."numbers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"e164" text NOT NULL,
	"status" text NOT NULL,
	"release_at" timestamp with time zone,
	"revision" integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX "numbers_e164_idx" ON "telephony"."numbers" USING btree ("e164");