#!/bin/sh
# Creates the restricted database role used by Kamailio.
#
# Kamailio only needs the `kamailio` schema (SIP users, dispatcher list, registrations).
# Table and view grants are applied by the migration in packages/db/sql/kamailio.
# The role's search_path lets Kamailio use unqualified table names such as `subscriber`.
set -eu

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<EOSQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'kamailio') THEN
    CREATE ROLE kamailio LOGIN PASSWORD '${KAMAILIO_DB_PASSWORD}';
  END IF;
END
\$\$;

ALTER ROLE kamailio SET search_path = kamailio, public;
EOSQL
