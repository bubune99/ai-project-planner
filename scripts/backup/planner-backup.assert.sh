#!/bin/bash
# Which dumps are kept, and when it warns. No database, no Docker.
set -u
here=$(cd "$(dirname "$0")" && pwd); d=$(mktemp -d); export BACKUP_DIR=$d; n=0; bad=0
ok() { n=$((n+1)); if ! eval "$1"; then bad=$((bad+1)); echo "FAIL: $2"; fi; }
for i in $(seq 0 200); do echo x > "$d/planner-$(date -d "2027-01-20 -$i days" +%F).dump"; done
TODAY=2027-01-21 bash "$here/planner-backup.sh" prune
ok '[ $(ls $d | wc -l) = 201 ]' "nothing is removed when today has no dump"
TODAY=2027-01-20 bash "$here/planner-backup.sh" prune
ok '[ -e $d/planner-2027-01-06.dump ] && [ ! -e $d/planner-2027-01-05.dump ]' "14 days are kept"
ok '[ -e $d/planner-2027-01-03.dump ] && [ -e $d/planner-2026-11-29.dump ]' "Sundays are kept for 90 days"
ok '[ ! -e $d/planner-2026-10-18.dump ]' "an older Sunday goes"
ok '[ -e $d/planner-2026-08-01.dump ] && [ -e $d/planner-2027-01-01.dump ]' "the first of each month stays"
ok 'bash $here/planner-backup.sh check >/dev/null 2>&1' "a fresh dump raises nothing"
touch -d "40 hours ago" $d/*.dump
ok '! bash $here/planner-backup.sh check >/dev/null 2>&1' "a dump older than 36 hours warns"
rm $d/*.dump
ok '! bash $here/planner-backup.sh check >/dev/null 2>&1' "no dump at all warns"
mkdir $d/bin; printf '#!/bin/sh\nexit 1\n' > $d/bin/docker; chmod +x $d/bin/docker; echo x > $d/planner-2027-01-19.dump; echo > $d/planner-backup.env
PATH=$d/bin:$PATH TODAY=2027-01-20 bash $here/planner-backup.sh run >/dev/null 2>&1; rc=$?
ok '[ $rc != 0 ] && [ -e $d/planner-2027-01-19.dump ] && [ ! -e $d/planner-2027-01-20.dump ]' "a failed dump keeps the last good one and leaves no half file"
rm -rf "$d"; echo "planner-backup: $((n-bad))/$n passed"; [ $bad = 0 ]
