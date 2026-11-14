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
-- Features have no number; this extension forwards every call to the ring group.
INSERT INTO telephony.sip_directory
    (id, business_id, number, display_name, sip_username, sip_ha1, enabled, forward_always, revision)
VALUES
    ('00000000-0000-4000-8000-000000000005', '10000000-0000-4000-8000-000000000001',
     '105', 'Group line', 'phone_e', md5('phone_e:pbx.test:vm-phone-password'), true,
     '20000000-0000-4000-8000-000000000001', 1);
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
-- One schedule is open all week and one is never open; each reaches the menu only on its own
-- branch and hangs up on the other.
INSERT INTO telephony.call_features (id, business_id, name, config, revision)
VALUES
    ('20000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001',
     'Always open', '{"kind":"business_hours","intervals":[{"day":1,"start":"00:00","end":"00:00"},{"day":2,"start":"00:00","end":"00:00"},{"day":3,"start":"00:00","end":"00:00"},{"day":4,"start":"00:00","end":"00:00"},{"day":5,"start":"00:00","end":"00:00"},{"day":6,"start":"00:00","end":"00:00"},{"day":7,"start":"00:00","end":"00:00"}],"openDestination":"20000000-0000-4000-8000-000000000002","closedDestination":null,"timezone":"America/New_York"}',
     1),
    ('20000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000001',
     'Always closed', '{"kind":"business_hours","intervals":[],"openDestination":null,"closedDestination":"20000000-0000-4000-8000-000000000002","timezone":"America/New_York"}',
     1);
INSERT INTO telephony.numbers (id, business_id, e164, status, revision)
VALUES
    ('30000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001',
     '+16315550101', 'active', 1),
    ('30000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001',
     '+16315550102', 'active', 1);
INSERT INTO telephony.number_routes (id, business_id, destination, revision)
VALUES
    ('30000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001',
     '20000000-0000-4000-8000-000000000003', 1),
    ('30000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001',
     '20000000-0000-4000-8000-000000000004', 1);
INSERT INTO telephony.blocked_callers (id, business_id, number, revision)
VALUES
    ('40000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
     '+15555550199', 1);
