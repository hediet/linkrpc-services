#!/bin/sh
set -eu

old_ifs=$IFS
IFS=,
for database in ${POSTGRES_DATABASES:?POSTGRES_DATABASES is required}; do
	case "$database" in
		""|*[!A-Za-z0-9_-]*)
			echo "Invalid PostgreSQL database name: $database" >&2
			exit 1
			;;
	esac
	if ! psql --username "$POSTGRES_USER" --dbname postgres --tuples-only --no-align \
		--command "SELECT 1 FROM pg_database WHERE datname = '$database'" | grep -qx 1; then
		createdb --username "$POSTGRES_USER" --maintenance-db=postgres "$database"
	fi
done
IFS=$old_ifs
