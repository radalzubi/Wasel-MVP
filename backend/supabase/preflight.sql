-- Run on the intended project after 015 and before 016. No record identifiers,
-- phone numbers, tokens or ride locations leave the database.
begin read only;
set local statement_timeout = '10s';
select count(*) as trips_with_competing_pending_offers
from (select trip_id from public.trip_offers where status='pending'
      group by trip_id having count(*)>1) collisions;
select count(*) as rides_to_drain from public.trips
where status not in ('completed','cancelled');
select to_regclass('public.one_active_trip_per_rider') is not null as rider_guard,
       to_regclass('public.one_pending_offer_per_trip') is not null as offer_guard,
       to_regprocedure('public.advance_dispatch(uuid,uuid,double precision)') is not null as advance_rpc,
       to_regprocedure('public.accept_trip_offer(uuid,uuid)') is not null as accept_rpc;
select count(distinct tablename) as realtime_tables_of_three
from pg_publication_tables
where pubname='supabase_realtime' and schemaname='public'
  and tablename in ('trips','trip_offers','drivers');
rollback;
