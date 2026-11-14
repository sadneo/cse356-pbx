-- Destinations that dialed a feature's number now name the feature by id.
UPDATE "telephony"."sip_directory" e SET forward_always = f.id::text FROM "telephony"."call_features" f WHERE f.business_id = e.business_id AND f.number = e.forward_always;
--> statement-breakpoint
UPDATE "telephony"."sip_directory" e SET forward_busy = f.id::text FROM "telephony"."call_features" f WHERE f.business_id = e.business_id AND f.number = e.forward_busy;
--> statement-breakpoint
UPDATE "telephony"."sip_directory" e SET forward_no_answer = f.id::text FROM "telephony"."call_features" f WHERE f.business_id = e.business_id AND f.number = e.forward_no_answer;
--> statement-breakpoint
UPDATE "telephony"."call_features" c SET config = jsonb_set(c.config, '{noAnswerDestination}', to_jsonb(f.id::text)) FROM "telephony"."call_features" f WHERE f.business_id = c.business_id AND f.number = c.config->>'noAnswerDestination';
--> statement-breakpoint
UPDATE "telephony"."call_features" c SET config = jsonb_set(c.config, '{timeoutDestination}', to_jsonb(f.id::text)) FROM "telephony"."call_features" f WHERE f.business_id = c.business_id AND f.number = c.config->>'timeoutDestination';
--> statement-breakpoint
UPDATE "telephony"."call_features" c SET config = jsonb_set(c.config, '{invalidDestination}', to_jsonb(f.id::text)) FROM "telephony"."call_features" f WHERE f.business_id = c.business_id AND f.number = c.config->>'invalidDestination';
--> statement-breakpoint
UPDATE "telephony"."call_features" c SET config = jsonb_set(c.config, '{entries}', (
  SELECT jsonb_object_agg(e.digit, coalesce(to_jsonb(f.id::text), e.target))
  FROM jsonb_each(c.config->'entries') e(digit, target)
  LEFT JOIN "telephony"."call_features" f ON f.business_id = c.business_id AND f.number = e.target #>> '{}'))
WHERE c.config->'entries' <> '{}'::jsonb;
--> statement-breakpoint
DROP VIEW telephony.kamailio_dial;--> statement-breakpoint
-- Kamailio dials extensions only; features are reached by id from FreeSWITCH.
CREATE VIEW telephony.kamailio_dial AS
SELECT d.business_id::varchar(36) AS business_id, d.number::varchar(8) AS number,
       d.sip_username::varchar(64) AS username, (d.forward_always IS NOT NULL)::int AS forward_always,
       coalesce(b.recording, false)::int AS record
FROM telephony.sip_directory d
LEFT JOIN telephony.billing_accounts b ON b.business_id = d.business_id
WHERE d.enabled;--> statement-breakpoint

