-- Run before deploying the backend. No rewriting existing rides on upgrade.
-- A duplicate pending offer deliberately blocks this migration for manual review.
create unique index if not exists one_pending_offer_per_trip
  on public.trip_offers (trip_id) where status = 'pending';
create index if not exists trip_offer_rounds on public.trip_offers (trip_id, driver_id);

-- A ranking pass can take several network calls. Lock the trip for each short
-- transaction, never across ranking. Both calls recheck the persisted state.
create or replace function public.advance_dispatch(
  p_trip_id uuid, p_driver_id uuid default null, p_score double precision default null
) returns jsonb
language plpgsql security invoker set search_path = pg_catalog, public as $$
declare
  ride public.trips%rowtype;
  offered uuid[];
  checked_at timestamptz;
begin
  select * into ride from public.trips where id = p_trip_id for update;
  if not found or ride.status not in ('requested', 'dispatching') then
    return jsonb_build_object('state', 'closed');
  end if;

  checked_at := clock_timestamp();
  update public.trip_offers set status = 'expired'
    where trip_id = p_trip_id and status = 'pending' and expires_at <= checked_at;

  -- In particular, a live fifth offer still has its full 15 seconds.
  if exists (select 1 from public.trip_offers
             where trip_id = p_trip_id and status in ('pending', 'accepted')) then
    return jsonb_build_object('state', 'busy');
  end if;

  offered := array(select driver_id from public.trip_offers where trip_id = p_trip_id);
  -- Check even if a previous process already expired or declined the last
  -- offer. Age also bounds trips for which no driver ever became available.
  if cardinality(offered) >= 5 or ride.created_at <= checked_at - interval '105 seconds'
      or ride.pickup_lat is null or ride.pickup_lng is null then
    update public.trips set status = 'cancelled', last_activity_at = checked_at,
      driver_id = null, bmp_score = null where id = p_trip_id;
    insert into public.trip_status_history (trip_id, status) values (p_trip_id, 'cancelled');
    return jsonb_build_object('state', 'cancelled', 'rider_id', ride.rider_id);
  end if;

  if p_driver_id is null then
    return jsonb_build_object('state', 'ready', 'offered', offered,
      'lat', ride.pickup_lat, 'lng', ride.pickup_lng);
  end if;

  if p_driver_id = any(offered) or p_score is null or not exists (
    select 1 from public.drivers where id = p_driver_id
      and is_available and is_online and is_approved
  ) then
    return jsonb_build_object('state', 'stale');
  end if;

  update public.trips set status = 'dispatching', driver_id = p_driver_id, bmp_score = p_score
    where id = p_trip_id;
  insert into public.trip_offers (trip_id, driver_id, status, expires_at)
    values (p_trip_id, p_driver_id, 'pending', checked_at + interval '15 seconds');
  return jsonb_build_object('state', 'offered');
end;
$$;

-- Serialize acceptance against the same trip lock. An expired or superseded
-- offer cannot claim the driver, and a busy driver cannot accept a second ride.
create or replace function public.accept_trip_offer(p_trip_id uuid, p_driver_id uuid)
returns jsonb language plpgsql security invoker set search_path = pg_catalog, public as $$
declare
  ride public.trips%rowtype;
  checked_at timestamptz;
begin
  select * into ride from public.trips where id = p_trip_id for update;
  if not found or ride.status <> 'dispatching' or ride.driver_id is distinct from p_driver_id then
    return jsonb_build_object('state', 'closed');
  end if;

  perform 1 from public.drivers where id = p_driver_id and is_available and is_approved for update;
  if not found or exists (
    select 1 from public.trips where driver_id = p_driver_id
      and status in ('accepted','en_route','arrived','in_progress')
  ) then return jsonb_build_object('state', 'busy'); end if;

  checked_at := clock_timestamp();
  update public.trip_offers set status = 'accepted'
    where trip_id = p_trip_id and driver_id = p_driver_id
      and status = 'pending' and expires_at > checked_at;
  if not found then return jsonb_build_object('state', 'expired'); end if;

  update public.trips set status = 'accepted', last_activity_at = checked_at where id = p_trip_id;
  update public.drivers set is_available = false, became_available_at = null where id = p_driver_id;
  insert into public.trip_status_history (trip_id, status) values (p_trip_id, 'accepted');
  return jsonb_build_object('state', 'accepted', 'rider_id', ride.rider_id);
end;
$$;

-- Don't leave an actionable offer on a trip cancelled before pickup.
create or replace function public.close_pending_offer()
returns trigger language plpgsql security invoker set search_path = pg_catalog, public as $$
begin
  update public.trip_offers set status = 'expired' where trip_id = new.id and status = 'pending';
  return new;
end;
$$;
drop trigger if exists expire_offer_on_cancel on public.trips;
create trigger expire_offer_on_cancel after update of status on public.trips
  for each row when (new.status = 'cancelled' and old.status <> 'cancelled')
  execute function public.close_pending_offer();

revoke execute on function public.advance_dispatch(uuid, uuid, double precision),
  public.accept_trip_offer(uuid, uuid), public.close_pending_offer() from public, anon, authenticated;
grant execute on function public.advance_dispatch(uuid, uuid, double precision),
  public.accept_trip_offer(uuid, uuid) to service_role;
