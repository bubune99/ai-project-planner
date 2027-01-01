#!/bin/bash
# Which dumps are kept, and when it warns. No database, no Docker.
set -u
here=$(cd "$(dirname "$0")" && pwd); d=$(mktemp -d); export BACKUP_DIR=$d; n=0; bad=0
ok() { n=$((n+1)); if ! eval "$1"; then bad=$((bad+1)); echo "FAIL: $2"; fi; }
# 40 weekly dumps up to Sunday 2027-01-17
for i in $(seq 0 39); do echo x > "$d/planner-$(date -d "2027-01-17 -$((i*7)) days" +%F).dump"; done
TODAY=2027-01-18 bash "$here/planner-backup.sh" prune
ok '[ $(ls $d | wc -l) = 40 ]' "nothing is removed when today has no dump"
TODAY=2027-01-17 bash "$here/planner-backup.sh" prune
ok '[ -e $d/planner-2027-01-10.dump ] && [ -e $d/planner-2026-10-25.dump ]' "90 days are kept"
ok '[ ! -e $d/planner-2026-10-18.dump ] && [ ! -e $d/planner-2026-09-27.dump ]' "older weeks go"
ok '[ -e $d/planner-2026-10-04.dump ] && [ -e $d/planner-2026-08-02.dump ]' "the first dump of each month stays"
ok 'bash $here/planner-backup.sh check >/dev/null 2>&1' "a fresh dump raises nothing"
touch -d "7 days ago" $d/*.dump
ok 'bash $here/planner-backup.sh check >/dev/null 2>&1' "a week-old dump raises nothing"
touch -d "9 days ago" $d/*.dump
ok '! bash $here/planner-backup.sh check >/dev/null 2>&1' "a dump older than 8 days warns"
rm $d/*.dump
ok '! bash $here/planner-backup.sh check >/dev/null 2>&1' "no dump at all warns"
mkdir $d/bin; printf '#!/bin/sh\nexit 1\n' > $d/bin/docker; chmod +x $d/bin/docker; echo x > $d/planner-2027-01-10.dump; echo > $d/planner-backup.env
PATH=$d/bin:$PATH TODAY=2027-01-17 bash $here/planner-backup.sh run >/dev/null 2>&1; rc=$?
ok '[ $rc != 0 ] && [ -e $d/planner-2027-01-10.dump ] && [ ! -e $d/planner-2027-01-17.dump ]' "a failed dump keeps the last good one and leaves no half file"
rm -rf "$d"; echo "planner-backup: $((n-bad))/$n passed"; [ $bad = 0 ]
