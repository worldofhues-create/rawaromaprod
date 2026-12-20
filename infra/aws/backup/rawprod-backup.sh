#!/usr/bin/env bash
# SHIP-RP: a restore point for the `rawprod` database, taken minutes before a deploy moves its schema.
#
# Until this script the only pg_dump of `rawprod` was the one inside the weekly restore drill
# (infra/aws/restore-drill/rawprod-drill.sh, its dump lines), so a migration that damaged rows on a
# Thursday could be answered only with the previous Sunday's dump or an RDS point-in-time restore of the
# whole shared instance, Alembic's database included. This is that drill's dump WITHOUT the restore:
#
#   1. pg_dump -Fc of `rawprod`, read with the owner URL deploy.sh already reads (/etc/rawprod/migrate.env)
#   2. pg_restore --list reads the archive back: it must parse and must hold table data
#   3. upload to s3://<backups>/rawprod/pg_dump/<UTC stamp>.dump, the prefix the drill writes
#   4. one line on stdout that infra/aws/ship.sh parses, and then checks against S3 from the laptop
#
# PLT-3: each run is also recorded in RawProd's own database, platform.backup_run (migration
# 2026-12-20-plt3-backup-run.sql): a row when it starts, closed when it ends with ok, bytes, or the failure
# in words. The public /health reads it, so RAW OS sees when the last good backup was. Written with the same
# owner URL, re-read from the env file for each write so it is never held in a variable. Best effort: a
# database that refuses the row (or a box before the migration) never fails the backup, and the warning
# goes to stderr, so stdout stays the one line ship.sh parses.
#
# Read-only on the database. Run as root ON the main box (ship.sh sends it over SSM). The vault's
# database is not dumped here or anywhere: its restore point is RDS point-in-time recovery, which ship.sh
# checks for `--role vault`.
set -euo pipefail
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-ap-southeast-2}"
export PGSSLROOTCERT="${PGSSLROOTCERT:-/etc/rawprod/rds-global-bundle.pem}" PGSSLMODE="${PGSSLMODE:-verify-full}"
ENVFILE="${RAWPROD_BACKUP_ENVFILE:-/etc/rawprod/migrate.env}"
BUCKET="${RAWPROD_BACKUP_BUCKET:-alembic-backups-470779420292-ap-southeast-2}"
PREFIX="${RAWPROD_BACKUP_PREFIX:-rawprod/pg_dump}"
# The dump of 2026-11-11 was 1.8 MB. Far below that is an empty or truncated archive, not a small one.
MIN_BYTES="${RAWPROD_BACKUP_MIN_BYTES:-500000}"

FINISHED=""
RUN_ID=""
BYTES=""

# PLT-3: psql with the owner URL, quiet, stdin as the script. Never prints the URL or psql's own errors.
record() {
  command -v psql >/dev/null 2>&1 || return 1
  local url
  url="$(grep -E '^DATABASE_URL=' "$ENVFILE" 2>/dev/null | head -1 | cut -d= -f2-)"
  [ -n "$url" ] || return 1
  psql "$url" -qtAX -v ON_ERROR_STOP=1 "$@" 2>/dev/null
}
not_recorded() { echo "rawprod-backup: this run is not recorded in platform.backup_run ($1); the backup itself goes on" >&2; }

# Close this run's row: finish true|false "detail".
finish() {
  FINISHED=1
  [ -n "$RUN_ID" ] || return 0
  record -v id="$RUN_ID" -v ok="$1" -v detail="${2:-}" -v bytes="$BYTES" >/dev/null <<'SQL' || not_recorded "its outcome could not be written"
update platform.backup_run
   set finished_at = now(), ok = :'ok'::boolean, detail = nullif(:'detail', ''), bytes = nullif(:'bytes', '')::bigint
 where backup_run_id = :'id'::uuid;
SQL
}

die() { finish false "$*"; echo "rawprod-backup FAILED: $*" >&2; exit 1; }

[ -f "$ENVFILE" ] || die "no $ENVFILE, so the database URL cannot be read"
SRC="$(grep -E '^DATABASE_URL=' "$ENVFILE" | head -1 | cut -d= -f2-)"
[ -n "$SRC" ] || die "$ENVFILE has no DATABASE_URL"

umask 077
W=""
# A stop that die() did not see (a command under set -e, a signal) still closes the run as failed.
on_exit() { local rc=$?; [ -n "$W" ] && rm -rf "$W"; if [ "$rc" -ne 0 ] && [ -z "$FINISHED" ]; then finish false "the script stopped with status $rc"; fi; }
trap on_exit EXIT
trap 'exit 143' TERM INT
W=$(mktemp -d)
TS=$(date -u +%Y%m%dT%H%M%SZ)
KEY="$PREFIX/$TS.dump"

RUN_ID="$(record -v kind=rawprod_pg_dump -v loc="s3://$BUCKET/$KEY" <<'SQL' || true
insert into platform.backup_run (kind, location) values (:'kind', :'loc') returning backup_run_id;
SQL
)"
RUN_ID="$(printf '%s' "$RUN_ID" | tr -d '[:space:]')"
if ! printf '%s' "$RUN_ID" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'; then
  RUN_ID=""
  not_recorded "the database did not take the row: no psql, or the table is not there yet"
fi

pg_dump "$SRC" -Fc -f "$W/rawprod.dump" || die "pg_dump failed"
unset SRC

# Read it back before it is called a backup. An archive pg_restore cannot list cannot be restored.
pg_restore --list "$W/rawprod.dump" > "$W/list.txt" || die "pg_restore --list could not read the archive"
ENTRIES=$(grep -c -v '^;' "$W/list.txt" || true)
TABLES=$(grep -c ' TABLE DATA ' "$W/list.txt" || true)
[ "$TABLES" -gt 0 ] || die "the archive lists no table data ($ENTRIES entries)"

BYTES=$(wc -c < "$W/rawprod.dump" | tr -d ' ')
[ "$BYTES" -ge "$MIN_BYTES" ] || die "the archive is $BYTES bytes, under the floor of $MIN_BYTES"
SHA=$( (command -v sha256sum >/dev/null 2>&1 && sha256sum "$W/rawprod.dump") || shasum -a 256 "$W/rawprod.dump" )
SHA="${SHA%% *}"

aws s3 cp --only-show-errors --sse AES256 "$W/rawprod.dump" "s3://$BUCKET/$KEY" || die "upload to s3://$BUCKET/$KEY failed"

finish true ""
echo "rawprod-backup OK bucket=$BUCKET key=$KEY bytes=$BYTES sha256=$SHA entries=$ENTRIES tables=$TABLES"
