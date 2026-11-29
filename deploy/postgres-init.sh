#!/bin/sh
set -eu
# Variables are passed to psql through stdin's \getenv, not process arguments.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv app_password STUDIO_POSTGRES_PASSWORD
\getenv controller_password STUDIO_CONTROLLER_PASSWORD
CREATE ROLE studio_app LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEROLE NOCREATEDB;
CREATE ROLE studio_controller LOGIN PASSWORD :'controller_password' NOSUPERUSER NOCREATEROLE NOCREATEDB;
ALTER DATABASE studio OWNER TO studio_app;
REVOKE ALL ON DATABASE studio FROM PUBLIC;
GRANT CONNECT ON DATABASE studio TO studio_controller;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO studio_app;
SQL
