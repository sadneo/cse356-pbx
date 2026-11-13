CREATE TABLE "pbx"."call_features" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_id" uuid NOT NULL,
	"number" text,
	"name" text NOT NULL,
	"config" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "call_feature_business_number_unique" UNIQUE("business_id","number")
);
--> statement-breakpoint
ALTER TABLE "pbx"."extensions" ADD COLUMN "forward_always" text;--> statement-breakpoint
ALTER TABLE "pbx"."extensions" ADD COLUMN "forward_busy" text;--> statement-breakpoint
ALTER TABLE "pbx"."extensions" ADD COLUMN "forward_no_answer" text;--> statement-breakpoint
CREATE INDEX "call_features_business_idx" ON "pbx"."call_features" USING btree ("business_id");