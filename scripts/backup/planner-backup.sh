#!/bin/bash
# Weekly copy of the planner database, run on the home server (Unraid). Reads only; needs Docker and one settings file:
#   planner-backup.env (mode 600, never in git):  DATABASE_URL=postgresql://...   (direct address, without "-pooler")
# planner-backup.sh run     dump, check that the dump can be read, keep 90 days + the first of each month
# planner-backup.sh check   warn when the newest good dump is older than 8 days (a weekly run, and a day's grace)
set -euo pipefail
umask 077
DIR="${BACKUP_DIR:?Set BACKUP_DIR to the folder for the dumps}"
ENV_FILE="${ENV_FILE:-$DIR/planner-backup.env}"
IMAGE="${PG_IMAGE:-postgres:17-alpine}"
TODAY="${TODAY:-$(date +%F)}"
MAX_HOURS=192
KEEP_DAYS=90
mkdir -p "$DIR"

warn() {
  echo "planner backup: $1" >&2
  local n=/usr/local/emhttp/webGui/scripts/notify
  [ -x "$n" ] && "$n" -e "Planner backup" -s "Planner database backup needs attention" -d "$1" -i alert || true
}
newest() { ls -1 "$DIR"/planner-????-??-??.dump 2>/dev/null | sort | tail -1; }

run() {
  local out="$DIR/planner-$TODAY.dump"
  trap 'rm -f "$out.part"; warn "The dump on $TODAY failed. The last good one is $(basename "$(newest)" 2>/dev/null || echo none)."' ERR
  # The address goes in by the settings file, so it shows in neither the process list nor the log.
  docker run --rm --env-file "$ENV_FILE" -e PGOPTIONS="-c default_transaction_read_only=on" "$IMAGE" \
    sh -c 'exec pg_dump --format=custom --no-owner --no-acl "$DATABASE_URL"' > "$out.part"
  # Readable from end to end, and it holds the tables that matter.
  docker run --rm -i "$IMAGE" sh -c 'cat > /tmp/d && pg_restore -f /dev/null /tmp/d && pg_restore -l /tmp/d' < "$out.part" > "$out.list"
  grep -q "TABLE DATA public project_steps" "$out.list" && grep -q "TABLE DATA public projects" "$out.list"
  rm -f "$out.list"; mv "$out.part" "$out"
  (cd "$DIR" && sha256sum "$(basename "$out")" > "$(basename "$out").sha256")
  trap - ERR
  prune
  echo "planner backup: $(basename "$out"), $(stat -c %s "$out") bytes"
}

# Nothing is removed unless a dump from today exists, so a broken job can never prune the good ones away.
prune() {
  [ -s "$DIR/planner-$TODAY.dump" ] || return 0
  local f d age month=""
  # Oldest first, so the first dump met in a month is the one kept for good.
  for f in "$DIR"/planner-????-??-??.dump; do
    d=$(basename "$f" .dump); d=${d#planner-}
    if [ "${d%-*}" != "$month" ]; then month=${d%-*}; continue; fi
    age=$(( ( $(date -d "$TODAY" +%s) - $(date -d "$d" +%s) + 43200 ) / 86400 ))
    [ "$age" -le "$KEEP_DAYS" ] && continue
    rm -f "$f" "$f.sha256" "$f.proof.json"
  done
}

check() {
  local f; f=$(newest)
  if [ -z "$f" ]; then warn "There is no dump at all."; return 1; fi
  local hours=$(( ( $(date +%s) - $(stat -c %Y "$f") ) / 3600 ))
  if [ "$hours" -gt "$MAX_HOURS" ]; then warn "The newest dump is $(( hours / 24 )) days old ($(basename "$f")). It should run every week."; return 1; fi
  echo "planner backup: newest is $(basename "$f"), $hours hours old"
}

case "${1:-}" in run) run ;; prune) prune ;; check) check ;; *) echo "Use: planner-backup.sh run | check"; exit 2 ;; esac
