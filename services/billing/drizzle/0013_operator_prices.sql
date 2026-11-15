CREATE TABLE "billing"."price_lists" (
	"version" integer PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text NOT NULL,
	"prices" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "billing"."invoices" ADD COLUMN "price_list_version" integer;--> statement-breakpoint
ALTER TABLE "billing"."invoices" ADD CONSTRAINT "invoices_price_list_version_price_lists_version_fk" FOREIGN KEY ("price_list_version") REFERENCES "billing"."price_lists"("version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
INSERT INTO "billing"."price_lists" ("version", "created_at", "created_by", "prices") VALUES (1, 'epoch', 'migration', '{"plan":{"price":"8.99","includedExtensions":5,"includedUsMinutes":250},"extension":"1.99","localNumber":"2.37","tollFreeNumber":"3.40","internationalCalling":"2.50","callRecording":"1.99","usage":{"usPerMinute":"0.02","tollFreeInPerMinute":"0.052","intlMultiplier":"3","intlMinimumPerMinute":"0.05"}}');--> statement-breakpoint
UPDATE "billing"."invoices" SET "price_list_version" = 1 WHERE "kind" = 'signup';
