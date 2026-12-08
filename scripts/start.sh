#!/bin/sh
# Container entry point: apply pending database migrations, then start the app.
# A failed migration stops the container, so a version never serves a schema it
# does not know.
set -eu

cd "$(dirname "$0")/.."

# Opt out with MIGRATE_ON_START=false, for example when a separate release step
# runs scripts/migrate.sh once before the containers start.
if [ "${MIGRATE_ON_START:-true}" = "false" ]; then
	echo "MIGRATE_ON_START=false: skipping database migrations"
	exec pnpm run start
fi

# Migrations need a direct Postgres connection. Set MIGRATE_DATABASE_URL when the
# app's DATABASE_URL goes through a pooler (PgBouncer).
MIGRATE_DATABASE_URL="${MIGRATE_DATABASE_URL:-${DATABASE_URL:-}}"

# Prisma holds an advisory lock while it migrates. A second container that starts
# at the same time gives up after about 10 s with P1002, so retry: the next run
# finds the migrations applied and exits at once.
MAX_ATTEMPTS=6
RETRY_SECONDS=5
attempt=1
until DATABASE_URL="$MIGRATE_DATABASE_URL" sh scripts/migrate.sh; do
	if [ "$attempt" -ge "$MAX_ATTEMPTS" ]; then
		echo "ERROR: database migrations failed after $attempt attempts" >&2
		exit 1
	fi
	echo "Database migrations failed (attempt $attempt/$MAX_ATTEMPTS), retrying in ${RETRY_SECONDS}s" >&2
	attempt=$((attempt + 1))
	sleep "$RETRY_SECONDS"
done

exec pnpm run start
