CREATE TABLE "telephony"."blocked_callers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"number" text NOT NULL,
	"revision" integer NOT NULL,
	"deleted" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE INDEX "blocked_callers_business_number_idx" ON "telephony"."blocked_callers" USING btree ("business_id","number");