-- Local Compose database only: one login role and schema per service, mirroring the platform.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE ROLE pbx_identity LOGIN NOINHERIT PASSWORD 'pbx-local-dev';
CREATE ROLE pbx_configuration LOGIN NOINHERIT PASSWORD 'pbx-local-dev';
CREATE ROLE pbx_telephony LOGIN NOINHERIT PASSWORD 'pbx-local-dev';
CREATE ROLE pbx_calls_media LOGIN NOINHERIT PASSWORD 'pbx-local-dev';
CREATE ROLE pbx_billing LOGIN NOINHERIT PASSWORD 'pbx-local-dev';
CREATE ROLE pbx_provisioning LOGIN NOINHERIT PASSWORD 'pbx-local-dev';

CREATE SCHEMA identity AUTHORIZATION pbx_identity;
CREATE SCHEMA pbx AUTHORIZATION pbx_configuration;
CREATE SCHEMA telephony AUTHORIZATION pbx_telephony;
CREATE SCHEMA calls_media AUTHORIZATION pbx_calls_media;
CREATE SCHEMA billing AUTHORIZATION pbx_billing;
CREATE SCHEMA provisioning AUTHORIZATION pbx_provisioning;
