#!/usr/bin/env bash
# Start an isolated, socket-only Postgres. Never connect to a configured database.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="${PG_BIN:-$(pg_config --bindir)}:$PATH"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/wasel.XXXXXXXX")
export PGHOST="$tmp" PGPORT=5432 PGUSER=postgres PGDATABASE=postgres
unset PGSERVICE PGSERVICEFILE PGHOSTADDR PGOPTIONS
trap 'pg_ctl -D "$tmp/db" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$tmp"' EXIT
initdb -D "$tmp/db" --no-sync --locale=C --auth-local=trust --auth-host=reject -U postgres >/dev/null
pg_ctl -D "$tmp/db" -o "-c listen_addresses='' -k $tmp" -l "$tmp/log" -w start >/dev/null
sql() { psql -X -qAt -v ON_ERROR_STOP=1 "$@"; }
sql -f dispatch.sql
echo 'PASS: expiry, fifth decline, restart, deadline, cancellation, acceptance, permissions, rollback'

trip=$(sql -c 'insert into trips(id) values(gen_random_uuid()) returning id')
a=$(sql -c 'insert into drivers(id) values(gen_random_uuid()) returning id')
b=$(sql -c 'insert into drivers(id) values(gen_random_uuid()) returning id')
# Keep A's transaction open using a pipe. Wait until Postgres confirms that B
# is actually blocked on A before committing. No timing-based race assumption.
mkfifo "$tmp/control"
sql < "$tmp/control" > "$tmp/a" &
worker=$!
exec 3>"$tmp/control"
echo "begin; select advance_dispatch('$trip','$a',0.8)->>'state';" >&3
echo "\! touch '$tmp/ready'" >&3
for _ in {1..100}; do [[ -f "$tmp/ready" ]] && break; sleep .05; done
[[ -f "$tmp/ready" ]]
PGAPPNAME=worker_b sql -c "select advance_dispatch('$trip','$b',0.9)->>'state'" > "$tmp/b" &
contender=$!
for _ in {1..100}; do
  waiting=$(sql -c "select count(*) from pg_stat_activity where application_name='worker_b' and wait_event_type='Lock'")
  [[ "$waiting" = 1 ]] && break
  sleep .05
done
[[ "$waiting" = 1 ]]
echo "commit;" >&3
exec 3>&-
wait "$worker"
wait "$contender"
[[ $(cat "$tmp/a") = offered && $(cat "$tmp/b") = busy ]]
[[ $(sql -c "select driver_id from trips where id='$trip'") = "$a" ]]
[[ $(sql -c "select driver_id from trip_offers where trip_id='$trip'") = "$a" ]]
echo 'PASS: concurrent workers committed exactly one matching trip and offer'
