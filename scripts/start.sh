#!/bin/sh
# Container entry point: apply pending database migrations, then start the app.
# A failed migration stops the container, so a version never serves a schema it
# does not know.
set -eu

cd "$(dirname "$0")/.."

# Opt out with MIGRATE_ON_START=false (or 0, any case), for example when a
# separate release step runs scripts/migrate.sh before the containers start.
case "$(printf '%s' "${MIGRATE_ON_START:-true}" | tr '[:upper:]' '[:lower:]')" in
false | 0)
	echo "MIGRATE_ON_START=${MIGRATE_ON_START}: skipping database migrations"
	exec pnpm run start
	;;
esac

# migrate-locked.mjs takes a Postgres advisory lock, so containers that start at
# the same time migrate one after the other. It uses MIGRATE_DATABASE_URL when
# set, else DATABASE_URL. It does not retry a failed migration.
#
# This shell is PID 1 and ignores SIGTERM by default, so forward it: docker stop
# then ends the migration step at once instead of after the kill timeout.
# Install the traps before the child starts, so no signal falls in between.
migrate_pid=
stopping=
trap 'stopping=143; [ -n "$migrate_pid" ] && kill -TERM "$migrate_pid" 2>/dev/null || true' TERM
trap 'stopping=130; [ -n "$migrate_pid" ] && kill -INT "$migrate_pid" 2>/dev/null || true' INT
node scripts/migrate-locked.mjs &
migrate_pid=$!
if [ "$stopping" = 130 ]; then kill -INT "$migrate_pid" 2>/dev/null || true; fi
if [ "$stopping" = 143 ]; then kill -TERM "$migrate_pid" 2>/dev/null || true; fi
status=0
wait "$migrate_pid" || status=$?
# wait returns early when a trapped signal arrives, so wait again until the
# process is gone and keep its real exit status.
while kill -0 "$migrate_pid" 2>/dev/null; do
	status=0
	wait "$migrate_pid" || status=$?
done
trap - TERM INT
if [ -n "$stopping" ]; then
	echo "Stop signal received during database migrations, exiting" >&2
	exit "$stopping"
fi
if [ "$status" -ne 0 ]; then
	echo "ERROR: database migrations failed (exit $status), not starting the app" >&2
	exit "$status"
fi

exec pnpm run start
