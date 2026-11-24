-- Staging load-test business in Telephony's projections. Run with psql -v n=<users>; rerunning
-- adds missing users and changes nothing else. pbx-staging-users prints the matching SIPp users.
BEGIN;

INSERT INTO telephony.sip_directory
    (id, business_id, number, display_name, sip_username, sip_ha1, enabled, revision)
SELECT ('10000000-0000-4000-8001-' || lpad(i::text, 12, '0'))::uuid,
       '10000000-0000-4000-8000-0000000000aa', (1000 + i)::text, 'Load ' || lpad(i::text, 4, '0'),
       'load_' || lpad(i::text, 4, '0'),
       md5('load_' || lpad(i::text, 4, '0') || ':pbx-staging.test:staging-load-password'), true, 1
FROM generate_series(1, :'n'::int) AS i
ON CONFLICT (id) DO NOTHING;

INSERT INTO telephony.call_features (id, business_id, name, config, revision)
VALUES
    ('10000000-0000-4000-8002-000000000001', '10000000-0000-4000-8000-0000000000aa', 'Load group',
     '{"kind":"ring_group","strategy":"simultaneous","members":[{"number":"1001","seconds":20},{"number":"1002","seconds":20}],"timeoutSeconds":null,"noAnswerDestination":null}',
     1),
    ('10000000-0000-4000-8002-000000000002', '10000000-0000-4000-8000-0000000000aa', 'Load menu',
     '{"kind":"ivr_menu","entries":{"1":"1001","2":"10000000-0000-4000-8002-000000000001"},"timeoutSeconds":5,"repeats":0,"timeoutDestination":"1001","invalidDestination":null,"greetingAssetId":null}',
     1)
ON CONFLICT (id) DO NOTHING;

-- Also the caller ID Kamailio presents to PSTN vendors, which the fake vendor checks.
INSERT INTO telephony.numbers (id, business_id, e164, status, revision)
VALUES ('10000000-0000-4000-8003-000000000001', '10000000-0000-4000-8000-0000000000aa',
        '+16315550100', 'active', 1)
ON CONFLICT (id) DO NOTHING;

INSERT INTO telephony.number_routes (id, business_id, destination, revision)
VALUES ('10000000-0000-4000-8003-000000000001', '10000000-0000-4000-8000-0000000000aa',
        '10000000-0000-4000-8002-000000000002', 1)
ON CONFLICT (id) DO NOTHING;

INSERT INTO telephony.billing_accounts (business_id, status, recording, international, revision)
VALUES ('10000000-0000-4000-8000-0000000000aa', 'active', false, false, 1)
ON CONFLICT (business_id) DO NOTHING;

COMMIT;
