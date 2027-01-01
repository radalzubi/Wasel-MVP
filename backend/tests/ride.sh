#!/usr/bin/env bash
# Fresh Docker services only. Do not accept, import or forward any host DB URL.
set -euo pipefail
cd "$(dirname "$0")"
network="wasel-ride-$(openssl rand -hex 8)"
db="$network-db"
rest="$network-rest"
cleanup() {
  docker rm -fv "$rest" "$db" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker network create "$network" >/dev/null
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
docker run --network "$network" --name "$db" -d -e POSTGRES_PASSWORD \
  postgis/postgis:17-3.5 -c wal_level=logical >/dev/null
sql() { docker exec -i "$db" psql -XqAt -U postgres -d postgres -v ON_ERROR_STOP=1 "$@"; }
for _ in {1..90}; do
  if docker exec "$db" pg_isready -q -h 127.0.0.1 -U postgres; then break; fi
  sleep 1
done
sql <<'SQL'
create role anon;
create role authenticated;
create role service_role bypassrls;
create schema auth;
create table auth.users(id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$select null::uuid$$;
create publication supabase_realtime;
SQL
for migration in ../supabase/migrations/0{01..15}_*.sql; do
  sql --single-transaction -f - < "$migration"
done
sql <<'SQL'
grant select, insert, update, delete on all tables in schema public to service_role;
insert into auth.users values ('11111111-1111-4111-8111-111111111111'),
                              ('22222222-2222-4222-8222-222222222222');
insert into riders(id,phone) values ('11111111-1111-4111-8111-111111111111','fixture-rider');
insert into drivers(id,phone,is_approved) values ('22222222-2222-4222-8222-222222222222','fixture-driver',true);
-- A legacy collision must stop the upgrade without losing either offer.
insert into trips(id,rider_id) values ('33333333-3333-4333-8333-333333333333','11111111-1111-4111-8111-111111111111');
insert into trip_offers(trip_id,driver_id) select trips.id,drivers.id from trips,drivers,generate_series(1,2);
SQL
sql -f - < ../supabase/preflight.sql
upgrade() { sql --single-transaction -f - < ../supabase/migrations/016_dispatch.sql; }
if upgrade >/dev/null 2>&1; then echo 'Duplicate upgrade should have failed'; exit 1; fi
[[ $(sql -c "select count(*) from trip_offers") == 2 ]]
[[ $(sql -c "select to_regprocedure('advance_dispatch(uuid,uuid,double precision)') is null") == t ]]
# Only the throwaway test fixture is discarded.
sql -c "delete from trips where id='33333333-3333-4333-8333-333333333333'"
upgrade
upgrade
sql -f - < ../supabase/preflight.sql
sql <<'SQL'
set role service_role;
do $$
begin
  assert advance_dispatch(null,null,null)->>'state' = 'closed';
  assert accept_trip_offer(null,null)->>'state' = 'closed';
  assert not exists (select from trips);
  assert not exists (select from trip_offers);
end $$;
SQL
echo 'PASS: migrations 001–016, duplicate refusal, repeated upgrade, no-op probes'
export PGRST_DB_URI="postgres://postgres:${POSTGRES_PASSWORD}@${db}:5432/postgres"
docker run --network "$network" --name "$rest" -p 127.0.0.1::3000 -d \
  -e PGRST_DB_URI -e PGRST_DB_ANON_ROLE=service_role \
  postgrest/postgrest:v14.18 >/dev/null
unset POSTGRES_PASSWORD PGRST_DB_URI
port=$(docker port "$rest" 3000/tcp | cut -d: -f2)
curl --silent --show-error --fail --retry 15 --retry-connrefused --retry-delay 1 \
  "http://127.0.0.1:$port/trips?select=id&limit=1" >/dev/null
WASEL_FIXTURE_PORT="$port" node --test ride.integration.js
