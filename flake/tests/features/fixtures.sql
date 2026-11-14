-- Disposable projection fixtures for one business; the tables come from Telephony's migrations.
INSERT INTO telephony.sip_directory
    (id, business_id, number, display_name, sip_username, sip_ha1, enabled, forward_busy,
     forward_no_answer, revision)
VALUES
    ('00000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
     '101', 'Answering phone', 'phone_a', md5('phone_a:pbx.test:vm-phone-password'), true,
     NULL, NULL, 1),
    ('00000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001',
     '102', 'Caller', 'caller_a', md5('caller_a:pbx.test:vm-phone-password'), true,
     NULL, NULL, 1),
    ('00000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001',
     '103', 'Busy phone', 'phone_c', md5('phone_c:pbx.test:vm-phone-password'), true,
     '101', NULL, 1),
    ('00000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000001',
     '104', 'Offline phone', 'phone_d', md5('phone_d:pbx.test:vm-phone-password'), true,
     NULL, '101', 1);
-- Features have no number; these extensions forward every call to the ring group or an external
-- number.
INSERT INTO telephony.sip_directory
    (id, business_id, number, display_name, sip_username, sip_ha1, enabled, forward_always, revision)
VALUES
    ('00000000-0000-4000-8000-000000000005', '10000000-0000-4000-8000-000000000001',
     '105', 'Group line', 'phone_e', md5('phone_e:pbx.test:vm-phone-password'), true,
     '20000000-0000-4000-8000-000000000001', 1),
    ('00000000-0000-4000-8000-000000000006', '10000000-0000-4000-8000-000000000001',
     '106', 'External line', 'phone_f', md5('phone_f:pbx.test:vm-phone-password'), true,
     '+12125551234', 1);
INSERT INTO telephony.call_features (id, business_id, name, config, revision)
VALUES
    ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
     'Group', '{"kind":"ring_group","strategy":"simultaneous","members":[{"number":"101","seconds":10}],"noAnswerDestination":null}',
     1),
    ('20000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001',
     'Menu', '{"kind":"ivr_menu","entries":{"1":"101"},"timeoutSeconds":5,"repeats":0,"timeoutDestination":null,"invalidDestination":null}',
     1);
INSERT INTO telephony.numbers (id, business_id, e164, status, revision)
VALUES
    ('30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
     '+16315550100', 'active', 1);
INSERT INTO telephony.number_routes (id, business_id, destination, revision)
VALUES
    ('30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
     '20000000-0000-4000-8000-000000000002', 1);
