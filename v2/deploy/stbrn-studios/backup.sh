#!/usr/bin/env bash
# Database dumps for the backup service. Restore one with:
#   pg_restore --clean --if-exists -d mapr <file>
#   backup.sh nightly       every night at 03:30 UTC, keep the last seven
#   backup.sh once <name>   one full dump now, as <name>.dump (deploy.sh, before a migration)
set -euo pipefail
PGPASSWORD=$(cat /run/secrets/pg_password)
export PGPASSWORD

dump() { # <file> [pg_dump options]
  local file=$1
  shift
  # Checked one by one: `set -e` is off in here when the caller asks "if dump".
  if ! pg_dump -Fc "$@" -f "$file.part" || ! mv "$file.part" "$file"; then
    rm -f "$file.part"
    echo "$(date -u +%FT%TZ) backup failed: $file not written" >&2
    return 1
  fi
  echo "$(date -u +%FT%TZ) wrote $file ($(du -h "$file" | cut -f1))"
}

case ${1:-} in
  once) dump "/backups/${2:?name}.dump" ;;
  nightly)
    trap 'exit 0' TERM INT
    while :; do
      now=$(date -u +%s)
      next=$(date -u -d 'today 03:30' +%s)
      [ "$next" -gt "$now" ] || next=$(date -u -d 'tomorrow 03:30' +%s)
      sleep $((next - now)) & wait $!
      # Article text and queued jobs come back by themselves from the feeds and the events.
      if dump "/backups/nightly-$(date -u +%F).dump" --exclude-table-data=articles --exclude-table-data=jobs; then
        find /backups -name 'nightly-*' -mtime +6 -delete
      fi
    done
    ;;
  *) echo "usage: backup.sh nightly | once <name>" >&2; exit 2 ;;
esac
