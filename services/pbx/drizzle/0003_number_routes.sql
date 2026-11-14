CREATE TABLE "pbx"."number_routes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"destination" text,
	"revision" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE INDEX "number_routes_business_idx" ON "pbx"."number_routes" USING btree ("business_id");