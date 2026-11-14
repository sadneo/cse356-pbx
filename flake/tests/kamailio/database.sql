-- Disposable fixtures. The adapter view and tables come from the real migrations.
CREATE ROLE pbx_telephony NOLOGIN;
CREATE ROLE pbx_kamailio LOGIN NOINHERIT PASSWORD 'vm-test-database-password';
CREATE SCHEMA telephony AUTHORIZATION pbx_telephony;
CREATE SCHEMA kamailio AUTHORIZATION pbx_kamailio;
SET ROLE pbx_telephony;
\i /etc/sip-test-tables.sql
\i /etc/sip-test-view.sql
\i /etc/sip-test-billing.sql
\i /etc/sip-test-features.sql
\i /etc/sip-test-recording.sql
\i /etc/sip-test-cdrs.sql
GRANT USAGE ON SCHEMA telephony TO pbx_kamailio;
GRANT SELECT ON telephony.kamailio_subscriber TO pbx_kamailio;
GRANT SELECT ON telephony.kamailio_dial TO pbx_kamailio;
GRANT INSERT ON telephony.kamailio_cdrs TO pbx_kamailio;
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
     '102', 'Caller B', 'caller_b', md5('caller_b:pbx.test:vm-phone-password'), true, 1);
