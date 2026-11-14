CREATE TABLE "pbx"."blocked_callers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"number" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "blocked_caller_business_number_unique" UNIQUE("business_id","number")
);
