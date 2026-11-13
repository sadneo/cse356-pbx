BEGIN;
SELECT pg_advisory_xact_lock(hashtext('pbx:kamailio-schema'));
SET LOCAL search_path TO kamailio, pg_catalog;
SELECT to_regclass('kamailio.version') IS NOT NULL AS initialized \gset
\if :initialized
-- Kamailio checks the upstream table versions at startup. Upgrade deliberately.
\else
\i /etc/pbx-kamailio/standard.sql
\i /etc/pbx-kamailio/location.sql
\endif
COMMIT;
