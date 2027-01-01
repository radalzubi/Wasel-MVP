-- Disposable cluster only. Reproduce the columns touched by migration 016,
-- without requiring PostGIS, Supabase Auth, Realtime or any account.
create role anon;
create role authenticated;
create role service_role;
create table drivers (
  id uuid primary key, is_available boolean default true, is_online boolean default true,
  is_approved boolean default true, became_available_at timestamptz
);
create table trips (
  id uuid primary key, rider_id uuid default gen_random_uuid(), driver_id uuid references drivers,
  pickup_lat float default 31.95, pickup_lng float default 35.91, bmp_score float,
  status text default 'requested', created_at timestamptz default now(), last_activity_at timestamptz
);
create table trip_offers (
  id uuid primary key default gen_random_uuid(), trip_id uuid references trips,
  driver_id uuid references drivers, status text default 'pending', expires_at timestamptz
);
create table trip_status_history (trip_id uuid references trips, status text);
grant select, insert, update on all tables in schema public to service_role;
\ir ../supabase/migrations/016_dispatch.sql

-- One real transaction per function call in the application. Force failures
-- inside a subtransaction here so we can inspect the rollback.
set role service_role;
do $$
declare
  trip uuid := gen_random_uuid();
  driver uuid;
  extra uuid := gen_random_uuid();
  attempt int;
  outcome jsonb;
begin
  assert not has_function_privilege('anon','advance_dispatch(uuid,uuid,double precision)','execute');
  assert not has_function_privilege('authenticated','accept_trip_offer(uuid,uuid)','execute');
  insert into trips(id) values (trip);
  insert into drivers(id) values (extra);
  assert advance_dispatch(trip)->>'state' = 'ready';
  for attempt in 1..5 loop
    driver := gen_random_uuid();
    insert into drivers(id) values (driver);
    outcome := advance_dispatch(trip, driver, 0.75);
    assert outcome->>'state' = 'offered';
    assert advance_dispatch(trip, extra, 0.4)->>'state' = 'busy';
    assert accept_trip_offer(trip, extra)->>'state' = 'closed';
    if attempt < 5 then
      update trip_offers set status = 'declined' where trip_id = trip and driver_id = driver;
      assert advance_dispatch(trip, driver, 0.75)->>'state' = 'stale';
    end if;
  end loop;
  update trip_offers set expires_at = now() - interval '1 minute' where trip_id = trip;
  assert accept_trip_offer(trip, driver)->>'state' = 'expired';
  assert advance_dispatch(trip, extra, 0.9)->>'state' = 'cancelled';
  assert advance_dispatch(trip)->>'state' = 'closed';
  assert (select count(*) from trip_offers where trip_id = trip) = 5;
  assert (select count(*) from trip_status_history where trip_id = trip and status = 'cancelled') = 1;

  -- Simulate a restart after offer five was resolved by the previous worker.
  for attempt in 1..2 loop
    trip := gen_random_uuid();
    insert into trips(id,status) values (trip,'dispatching');
    insert into trip_offers(trip_id, driver_id, status)
      select trip, id, case when attempt = 1 then 'expired' else 'declined' end
      from drivers where id <> extra limit 5;
    assert advance_dispatch(trip, extra, 0.9)->>'state' = 'cancelled';
    assert (select count(*) from trip_offers where trip_id = trip) = 5;
  end loop;

  trip := gen_random_uuid();
  insert into trips(id,created_at) values (trip,now() - interval '106 seconds');
  assert advance_dispatch(trip)->>'state' = 'cancelled';

  trip := gen_random_uuid();
  insert into trips(id) values (trip);
  assert advance_dispatch(trip, extra, 0.6)->>'state' = 'offered';
  update trips set status = 'cancelled' where id = trip;
  assert accept_trip_offer(trip, extra)->>'state' = 'closed';
  assert not exists(select 1 from trip_offers where trip_id = trip and status = 'pending');

  trip := gen_random_uuid();
  insert into trips(id) values (trip);
  assert advance_dispatch(trip, extra, 0.6)->>'state' = 'offered';
  assert accept_trip_offer(trip, extra)->>'state' = 'accepted';
  assert accept_trip_offer(trip, extra)->>'state' = 'closed';
  assert advance_dispatch(trip, driver, 1.0)->>'state' = 'closed';
  assert (select status from trips where id = trip) = 'accepted';
  assert not (select is_available from drivers where id = extra);

  -- Reconnecting must not let one driver take two active trips.
  update drivers set is_available = true where id = extra;
  trip := gen_random_uuid();
  insert into trips(id) values (trip);
  assert advance_dispatch(trip, extra, 0.6)->>'state' = 'offered';
  assert accept_trip_offer(trip, extra)->>'state' = 'busy';
end;
$$;
reset role;

-- A failed insert must roll back the trip assignment, too.
alter table trip_offers add constraint reject_fixture check (status <> 'pending') not valid;
do $$
declare
  trip uuid := gen_random_uuid();
  driver uuid := gen_random_uuid();
begin
  insert into drivers(id) values (driver);
  insert into trips(id) values (trip);
  begin
    perform advance_dispatch(trip, driver, 0.5);
    raise exception 'Expected insert to fail';
  exception when check_violation then null;
  end;
  assert (select status = 'requested' and driver_id is null from trips where id = trip);
end;
$$;
alter table trip_offers drop constraint reject_fixture;
