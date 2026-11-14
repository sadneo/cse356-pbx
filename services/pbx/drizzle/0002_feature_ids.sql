-- Destinations that dialed a feature's number now name the feature by id.
UPDATE "pbx"."extensions" e SET forward_always = f.id::text FROM "pbx"."call_features" f WHERE f.business_id = e.business_id AND f.number = e.forward_always;
--> statement-breakpoint
UPDATE "pbx"."extensions" e SET forward_busy = f.id::text FROM "pbx"."call_features" f WHERE f.business_id = e.business_id AND f.number = e.forward_busy;
--> statement-breakpoint
UPDATE "pbx"."extensions" e SET forward_no_answer = f.id::text FROM "pbx"."call_features" f WHERE f.business_id = e.business_id AND f.number = e.forward_no_answer;
--> statement-breakpoint
UPDATE "pbx"."call_features" c SET config = jsonb_set(c.config, '{noAnswerDestination}', to_jsonb(f.id::text)) FROM "pbx"."call_features" f WHERE f.business_id = c.business_id AND f.number = c.config->>'noAnswerDestination';
--> statement-breakpoint
UPDATE "pbx"."call_features" c SET config = jsonb_set(c.config, '{timeoutDestination}', to_jsonb(f.id::text)) FROM "pbx"."call_features" f WHERE f.business_id = c.business_id AND f.number = c.config->>'timeoutDestination';
--> statement-breakpoint
UPDATE "pbx"."call_features" c SET config = jsonb_set(c.config, '{invalidDestination}', to_jsonb(f.id::text)) FROM "pbx"."call_features" f WHERE f.business_id = c.business_id AND f.number = c.config->>'invalidDestination';
--> statement-breakpoint
UPDATE "pbx"."call_features" c SET config = jsonb_set(c.config, '{entries}', (
  SELECT jsonb_object_agg(e.digit, coalesce(to_jsonb(f.id::text), e.target))
  FROM jsonb_each(c.config->'entries') e(digit, target)
  LEFT JOIN "pbx"."call_features" f ON f.business_id = c.business_id AND f.number = e.target #>> '{}'))
WHERE c.config->'entries' <> '{}'::jsonb;
--> statement-breakpoint

