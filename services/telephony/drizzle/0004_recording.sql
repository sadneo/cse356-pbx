ALTER TABLE "telephony"."billing_accounts" ADD COLUMN "recording" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Every enabled extension diverts to voicemail, so Kamailio only needs forward-always and whether
-- the business records its calls.
DROP VIEW telephony.kamailio_dial;--> statement-breakpoint
CREATE VIEW telephony.kamailio_dial AS
SELECT d.business_id::varchar(36) AS business_id, d.number::varchar(8) AS number,
       d.sip_username::varchar(64) AS username, (d.forward_always IS NOT NULL)::int AS forward_always,
       coalesce(b.recording, false)::int AS record
FROM telephony.sip_directory d
LEFT JOIN telephony.billing_accounts b ON b.business_id = d.business_id
WHERE d.enabled
UNION ALL
SELECT business_id::varchar(36), number::varchar(8), ''::varchar(64), 0, 0
FROM telephony.call_features
WHERE number IS NOT NULL AND NOT deleted;
