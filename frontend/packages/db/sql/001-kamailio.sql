-- Kamailio schema, applied after the Drizzle migrations by `pnpm db:migrate`.
--
-- Kamailio only ever talks to the `kamailio` schema (its role has no access to public tables):
--   * subscriber, dispatcher and address are VIEWS over the application tables, so editing an
--     extension or a media node in the dashboard is immediately visible to Kamailio.
--   * location / location_attrs are real tables owned by Kamailio's usrloc module. Registrations
--     live in Postgres (write-back by default, DB-only with KAMAILIO_USRLOC_DB_MODE=3), so a
--     standby Kamailio node can pick them up after failover.
--   * trusted is an empty table: the permissions module insists on it even though only the
--     `address` table is used.
--   * version tells Kamailio which table layout it is dealing with (numbers match Kamailio 5.6).
--
-- The script is idempotent and safe to run on every deploy.

CREATE SCHEMA IF NOT EXISTS kamailio;

CREATE TABLE IF NOT EXISTS kamailio.version (
    id SERIAL PRIMARY KEY NOT NULL,
    table_name VARCHAR(32) NOT NULL,
    table_version INTEGER DEFAULT 0 NOT NULL,
    CONSTRAINT version_table_name_idx UNIQUE (table_name)
);

INSERT INTO kamailio.version (table_name, table_version) VALUES
    ('version', 1),
    ('location', 9),
    ('location_attrs', 1),
    ('subscriber', 7),
    ('dispatcher', 4),
    ('address', 6),
    ('trusted', 6)
ON CONFLICT (table_name) DO UPDATE SET table_version = EXCLUDED.table_version;

-- Required by the permissions module (it loads `trusted` and `address` together); stays empty.
CREATE TABLE IF NOT EXISTS kamailio.trusted (
    id SERIAL PRIMARY KEY NOT NULL,
    src_ip VARCHAR(50) NOT NULL,
    proto VARCHAR(4) NOT NULL,
    from_pattern VARCHAR(64) DEFAULT NULL,
    ruri_pattern VARCHAR(64) DEFAULT NULL,
    tag VARCHAR(64),
    priority INTEGER DEFAULT 0 NOT NULL
);

-- ---------------------------------------------------------------------------
-- usrloc: registered contacts (desk phones, softphones, browsers)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS kamailio.location (
    id SERIAL PRIMARY KEY NOT NULL,
    ruid VARCHAR(64) DEFAULT '' NOT NULL,
    username VARCHAR(64) DEFAULT '' NOT NULL,
    domain VARCHAR(64) DEFAULT NULL,
    contact VARCHAR(512) DEFAULT '' NOT NULL,
    received VARCHAR(128) DEFAULT NULL,
    path VARCHAR(512) DEFAULT NULL,
    expires TIMESTAMP WITHOUT TIME ZONE DEFAULT '2030-05-28 21:32:15' NOT NULL,
    q REAL DEFAULT 1.0 NOT NULL,
    callid VARCHAR(255) DEFAULT 'Default-Call-ID' NOT NULL,
    cseq INTEGER DEFAULT 1 NOT NULL,
    last_modified TIMESTAMP WITHOUT TIME ZONE DEFAULT '2000-01-01 00:00:01' NOT NULL,
    flags INTEGER DEFAULT 0 NOT NULL,
    cflags INTEGER DEFAULT 0 NOT NULL,
    user_agent VARCHAR(255) DEFAULT '' NOT NULL,
    socket VARCHAR(64) DEFAULT NULL,
    methods INTEGER DEFAULT NULL,
    instance VARCHAR(255) DEFAULT NULL,
    reg_id INTEGER DEFAULT 0 NOT NULL,
    server_id INTEGER DEFAULT 0 NOT NULL,
    connection_id INTEGER DEFAULT 0 NOT NULL,
    keepalive INTEGER DEFAULT 0 NOT NULL,
    partition INTEGER DEFAULT 0 NOT NULL,
    CONSTRAINT location_ruid_idx UNIQUE (ruid)
);

CREATE INDEX IF NOT EXISTS location_account_contact_idx ON kamailio.location (username, domain, contact);
CREATE INDEX IF NOT EXISTS location_expires_idx ON kamailio.location (expires);
CREATE INDEX IF NOT EXISTS location_tcpcon_idx ON kamailio.location (connection_id);
CREATE INDEX IF NOT EXISTS location_connection_idx ON kamailio.location (server_id, connection_id);

CREATE TABLE IF NOT EXISTS kamailio.location_attrs (
    id SERIAL PRIMARY KEY NOT NULL,
    ruid VARCHAR(64) DEFAULT '' NOT NULL,
    username VARCHAR(64) DEFAULT '' NOT NULL,
    domain VARCHAR(64) DEFAULT NULL,
    aname VARCHAR(64) DEFAULT '' NOT NULL,
    atype INTEGER DEFAULT 0 NOT NULL,
    avalue VARCHAR(512) DEFAULT '' NOT NULL,
    last_modified TIMESTAMP WITHOUT TIME ZONE DEFAULT '2000-01-01 00:00:01' NOT NULL
);

CREATE INDEX IF NOT EXISTS location_attrs_account_record_idx ON kamailio.location_attrs (username, domain, ruid);
CREATE INDEX IF NOT EXISTS location_attrs_last_modified_idx ON kamailio.location_attrs (last_modified);

-- ---------------------------------------------------------------------------
-- auth_db: SIP digest credentials, derived from public.extensions
-- ---------------------------------------------------------------------------
-- Only HA1 hashes exist in the application tables, so the plain `password` column stays empty
-- and Kamailio must run auth_db with calculate_ha1 = 0.
CREATE OR REPLACE VIEW kamailio.subscriber AS
SELECT
    0::INTEGER AS id,
    e.sip_username::VARCHAR(64) AS username,
    t.sip_domain::VARCHAR(64) AS domain,
    ''::VARCHAR(64) AS password,
    e.sip_ha1::VARCHAR(128) AS ha1,
    e.sip_ha1b::VARCHAR(128) AS ha1b
FROM public.extensions e
JOIN public.tenants t ON t.id = e.tenant_id
WHERE e.enabled;

-- ---------------------------------------------------------------------------
-- dispatcher: FreeSWITCH media nodes (set 1)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW kamailio.dispatcher AS
SELECT
    n.id::INTEGER AS id,
    n.set_id::INTEGER AS setid,
    ('sip:' || n.host || ':' || n.port)::VARCHAR(192) AS destination,
    0::INTEGER AS flags,
    n.priority::INTEGER AS priority,
    ('weight=' || n.weight || ';duid=' || n.name)::VARCHAR(128) AS attrs,
    n.name::VARCHAR(64) AS description
FROM public.freeswitch_nodes n
WHERE n.enabled;

-- ---------------------------------------------------------------------------
-- permissions: addresses Kamailio treats as FreeSWITCH (group 1)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW kamailio.address AS
SELECT
    n.id::INTEGER AS id,
    1::INTEGER AS grp,
    n.host::VARCHAR(50) AS ip_addr,
    32::INTEGER AS mask,
    n.port::SMALLINT AS port,
    n.name::VARCHAR(64) AS tag
FROM public.freeswitch_nodes n
WHERE n.enabled;

-- ---------------------------------------------------------------------------
-- Grants for the restricted `kamailio` login role (created by infra/postgres/init)
-- ---------------------------------------------------------------------------
-- Views execute with the privileges of their owner, so the role needs no access to public tables.
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'kamailio') THEN
        GRANT USAGE ON SCHEMA kamailio TO kamailio;
        GRANT SELECT ON kamailio.version, kamailio.subscriber, kamailio.dispatcher, kamailio.address, kamailio.trusted TO kamailio;
        GRANT SELECT, INSERT, UPDATE, DELETE ON kamailio.location, kamailio.location_attrs TO kamailio;
        GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA kamailio TO kamailio;
    END IF;
END
$$;
