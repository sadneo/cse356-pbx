-- db_postgres exposes varchar as the string type required by auth_db.
CREATE VIEW telephony.kamailio_subscriber AS
SELECT sip_username::varchar(64) AS username, sip_ha1::varchar(64) AS ha1,
       business_id::varchar(36) AS business_id, id::varchar(36) AS extension_id,
       number::varchar(8) AS number
FROM telephony.sip_directory
WHERE enabled;
