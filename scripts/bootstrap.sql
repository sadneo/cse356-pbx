REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE ROLE pbx_identity LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
CREATE ROLE pbx_configuration LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
CREATE ROLE pbx_telephony LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
CREATE ROLE pbx_calls_media LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
CREATE ROLE pbx_billing LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
CREATE ROLE pbx_provisioning LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;

CREATE SCHEMA identity AUTHORIZATION pbx_identity;
CREATE SCHEMA pbx AUTHORIZATION pbx_configuration;
CREATE SCHEMA telephony AUTHORIZATION pbx_telephony;
CREATE SCHEMA calls_media AUTHORIZATION pbx_calls_media;
CREATE SCHEMA billing AUTHORIZATION pbx_billing;
CREATE SCHEMA provisioning AUTHORIZATION pbx_provisioning;

-- Drizzle's migrator issues CREATE SCHEMA IF NOT EXISTS even for an existing,
-- owned schema. PostgreSQL checks database CREATE before checking existence.
-- This does not grant access to any other module's existing schemas or tables.
GRANT CREATE ON DATABASE pbx TO pbx_identity, pbx_configuration, pbx_telephony, pbx_calls_media, pbx_billing, pbx_provisioning;
