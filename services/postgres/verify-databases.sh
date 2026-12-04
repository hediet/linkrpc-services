#!/bin/sh
set -eu

pg_isready --username "${POSTGRES_USER:?POSTGRES_USER is required}" --dbname postgres
old_ifs=$IFS
IFS=,
for database in ${POSTGRES_DATABASES:?POSTGRES_DATABASES is required}; do
	if ! psql --username "$POSTGRES_USER" --dbname postgres --tuples-only --no-align \
		--command "SELECT 1 FROM pg_database WHERE datname = '$database'" | grep -qx 1; then
		echo "Required PostgreSQL database is missing: $database" >&2
		exit 1
	fi
done
IFS=$old_ifs
