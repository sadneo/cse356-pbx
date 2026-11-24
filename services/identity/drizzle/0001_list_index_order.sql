DROP INDEX "identity"."support_business_created_idx";--> statement-breakpoint
DROP INDEX "identity"."support_created_idx";--> statement-breakpoint
CREATE INDEX "support_business_created_idx" ON "identity"."support_tickets" USING btree ("business_id","created_at","id");--> statement-breakpoint
CREATE INDEX "support_created_idx" ON "identity"."support_tickets" USING btree ("created_at","id");