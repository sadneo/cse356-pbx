-- Disposable fixtures; the tables and grants come from Telephony's migrations.
INSERT INTO telephony.sip_directory
    (id, business_id, number, display_name, sip_username, sip_ha1, enabled, revision)
VALUES
    ('00000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
     '101', 'Phone A', 'phone_a', md5('phone_a:pbx.test:vm-phone-password'), true, 1),
    ('00000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000002',
     '101', 'Phone B', 'phone_b', md5('phone_b:pbx.test:vm-phone-password'), true, 1),
    ('00000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001',
     '102', 'Caller A', 'caller_a', md5('caller_a:pbx.test:vm-phone-password'), true, 1),
    ('00000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000002',
     '102', 'Caller B', 'caller_b', md5('caller_b:pbx.test:vm-phone-password'), true, 1),
    ('00000000-0000-4000-8000-000000000005', '10000000-0000-4000-8000-000000000001',
     '105', 'Transferee', 'phone_t', md5('phone_t:pbx.test:vm-phone-password'), true, 1),
    ('00000000-0000-4000-8000-000000000006', '10000000-0000-4000-8000-000000000002',
     '106', 'Failover', 'phone_f', md5('phone_f:pbx.test:vm-phone-password'), true, 1);
