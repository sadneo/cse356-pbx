ALTER TABLE "calls_media"."call_legs" DROP CONSTRAINT "call_legs_session_id_call_sessions_id_fk";
--> statement-breakpoint
DROP INDEX "calls_media"."legs_session_idx";--> statement-breakpoint
ALTER TABLE "calls_media"."call_sessions" DROP CONSTRAINT "call_sessions_pkey";--> statement-breakpoint
ALTER TABLE "calls_media"."call_sessions" ADD CONSTRAINT "call_sessions_business_id_id_pk" PRIMARY KEY("business_id","id");--> statement-breakpoint
INSERT INTO "calls_media"."call_sessions" (business_id, id, started_at, ended_at)
SELECT business_id, session_id, min(started_at), max(ended_at)
FROM "calls_media"."call_legs" GROUP BY business_id, session_id
ON CONFLICT (business_id, id) DO UPDATE
SET started_at = EXCLUDED.started_at, ended_at = EXCLUDED.ended_at;--> statement-breakpoint
ALTER TABLE "calls_media"."call_legs" ADD CONSTRAINT "call_legs_business_id_session_id_call_sessions_business_id_id_fk" FOREIGN KEY ("business_id","session_id") REFERENCES "calls_media"."call_sessions"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "legs_session_idx" ON "calls_media"."call_legs" USING btree ("business_id","session_id");
