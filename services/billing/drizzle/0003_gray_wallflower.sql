CREATE TABLE "billing"."card_setups" (
	"request_id" uuid PRIMARY KEY NOT NULL,
	"business_id" uuid NOT NULL,
	"setup_intent_id" text,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_setups_setup_intent_id_unique" UNIQUE("setup_intent_id")
);
--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD COLUMN "stripe_customer_id" text;--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD COLUMN "default_payment_method_id" text;--> statement-breakpoint
ALTER TABLE "billing"."card_setups" ADD CONSTRAINT "card_setups_business_id_accounts_business_id_fk" FOREIGN KEY ("business_id") REFERENCES "billing"."accounts"("business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing"."accounts" ADD CONSTRAINT "accounts_stripe_customer_id_unique" UNIQUE("stripe_customer_id");