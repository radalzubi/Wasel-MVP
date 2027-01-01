import { supabaseAdmin as supabase } from '../lib/supabase';
import { haversineKm } from './geo';
import { bmpScore, DriverCandidate, TIER_RADIUS_KM } from './scoring';
import { sendPush } from '../lib/push';

const MAX_SEARCH_RADIUS_KM   = 10;
const CLEANUP_INTERVAL_MS    = 30 * 60 * 1_000;  // 30 minutes
const OFFER_RETENTION_MS     =  2 * 60 * 60 * 1_000;  // 2 hours
const HISTORY_RETENTION_MS   = 90 * 24 * 60 * 60 * 1_000; // 90 days

// When TEST_BYPASS_ENABLED is set (or NODE_ENV is dev/test), ignore geographic
// distance so cross-region testing works (e.g. driver in Indiana, rider in Amman).
// Production deployments without the flag always use the real radius.
const EFFECTIVE_RADIUS_KM =
  process.env.NODE_ENV === 'development' ||
  process.env.NODE_ENV === 'test' ||
  process.env.TEST_BYPASS_ENABLED === 'true'
    ? 99_999
    : MAX_SEARCH_RADIUS_KM;

const POLLER_INTERVAL_MS = 5_000;

type DispatchState =
  | { state: 'ready'; offered: string[]; lat: number; lng: number }
  | { state: 'cancelled'; rider_id: string }
  | { state: 'busy' | 'closed' | 'stale' | 'offered' };

// PostgreSQL owns expiry, the round budget and assignment. The ranking between
// calls is speculative. Only a committed offer can trigger a driver push.
async function advance(tripId: string, winner?: { driverId: string; score: number }): Promise<DispatchState> {
  const { data, error } = await supabase.rpc('advance_dispatch', {
    p_trip_id: tripId, p_driver_id: winner?.driverId ?? null, p_score: winner?.score ?? null,
  });
  if (error) throw error;
  const result: DispatchState = data;
  if (result.state === 'cancelled') {
    const { data: rider } = await supabase.from('riders').select('push_token')
      .eq('id', result.rider_id).maybeSingle();
    sendPush(rider?.push_token, '😔 No Drivers Available',
      "We couldn't find a driver nearby. Please try again in a few minutes.",
      { type: 'trip_auto_cancelled', tripId });
  }
  return result;
}

export async function dispatchTrip(tripId: string): Promise<string | null> {
  const round = await advance(tripId);
  if (round.state !== 'ready') return null;
  const { lat: pickupLat, lng: pickupLng } = round;
  const alreadyOffered = new Set(round.offered);

  // Re-query live availability every round so driver status is fresh.
  // location_lat / location_lng are plain float columns — always safe for JS arithmetic.
  const { data: drivers, error } = await supabase
    .from('drivers')
    .select('id, location_lat, location_lng, subscription_tier, activity_score, became_available_at, average_rating')
    .eq('is_online', true)
    .eq('is_available', true)
    .eq('is_approved', true);

  if (error) throw error;
  if (!drivers?.length) {
    // No online/available drivers right now — leave the trip in its current state
    // so the poller can retry once drivers come online.
    return null;
  }

  // P5: Look up active subscription tiers for all candidate drivers.
  // A driver may have a paid subscription with a higher tier than their
  // drivers.subscription_tier default.  We take the highest active tier.
  const driverIds = drivers.map((d) => d.id);
  const now = new Date().toISOString();
  const { data: activeSubs, error: subscriptionError } = await supabase
    .from('subscriptions')
    .select('driver_id, tier')
    .gt('expires_at', now)
    .in('driver_id', driverIds);

  if (subscriptionError) throw subscriptionError;

  // Build a map: driverId → highest active subscription tier
  const activeSubTier = new Map<string, number>();
  for (const sub of activeSubs ?? []) {
    const current = activeSubTier.get(sub.driver_id) ?? 0;
    if (sub.tier > current) activeSubTier.set(sub.driver_id, sub.tier);
  }

  type ScoredDriver = { driverId: string; score: number };

  const scored: ScoredDriver[] = drivers
    .filter((d) => !alreadyOffered.has(d.id))
    .map((d) => {
      if (d.location_lat == null || d.location_lng == null) return null;
      const distKm = haversineKm(pickupLat, pickupLng, d.location_lat, d.location_lng);
      const effectiveTier = (activeSubTier.get(d.id) ?? d.subscription_tier ?? 1) as 1 | 2 | 3;

      // In dev/test mode EFFECTIVE_RADIUS_KM is 99_999 — bypass tier radius too.
      const tierRadius = EFFECTIVE_RADIUS_KM < 10_000
        ? (TIER_RADIUS_KM[effectiveTier] ?? TIER_RADIUS_KM[0])
        : EFFECTIVE_RADIUS_KM;
      if (distKm > tierRadius) return null;

      // P5: Real idle time derived from became_available_at instead of the
      //     stale idle_time_minutes column that was never updated.
      const idleMinutes = d.became_available_at
        ? (Date.now() - new Date(d.became_available_at).getTime()) / 60_000
        : 0;

      const candidate: DriverCandidate = {
        id:                d.id,
        subscription_tier: effectiveTier,
        activity_score:    d.activity_score ?? 0.5,
        idle_time_minutes: idleMinutes,
        average_rating:    d.average_rating ?? 5.0,
      };

      return { driverId: d.id, score: bmpScore(candidate, distKm) };
    })
    .filter((d): d is ScoredDriver => d !== null)
    .sort((a, b) => b.score - a.score);

  if (!scored.length) {
    // All nearby drivers already received an offer — let the poller retry.
    return null;
  }

  const winner = scored[0];

  const result = await advance(tripId, winner);
  if (result.state !== 'offered') return null;

  // Fire-and-forget: push the driver about the new offer.
  void Promise.resolve(
    supabase
      .from('drivers')
      .select('push_token, name')
      .eq('id', winner.driverId)
      .maybeSingle(),
  ).then(({ data }) => {
    if (data?.push_token) {
      sendPush(
        data.push_token,
        '🚗 New Ride Request',
        `Pickup nearby — accept within 15 seconds`,
        { type: 'new_offer', tripId },
      );
    }
  }).catch((err: unknown) => console.error('[dispatch] push token fetch failed:', err));

  // No setTimeout here — the poller owns the retry lifecycle (P6).
  return winner.driverId;
}

// ----------------------------------------------------------------
// startDataCleanupJob — periodic deletion of stale operational data
//
// Without this, trip_offers accumulate at a rate of ~5 per trip (one per
// dispatch round). After 10,000 trips that's 50,000+ rows that are never
// read again. trip_status_history grows at ~5 entries per trip similarly.
//
// Schedule:
//   trip_offers (non-pending)  → deleted after 2 hours
//   trip_status_history        → deleted after 90 days
//
// 'pending' offers are never deleted here — the dispatch poller owns them.
// ----------------------------------------------------------------
export function startDataCleanupJob(): ReturnType<typeof setInterval> {
  async function runCleanup() {
    try {
      const now = Date.now();
      const offerCutoff   = new Date(now - OFFER_RETENTION_MS).toISOString();
      const historyCutoff = new Date(now - HISTORY_RETENTION_MS).toISOString();

      // Remove resolved offers (expired, declined, accepted) older than 2h.
      // Pending offers are excluded — the poller still needs them.
      const { error: offerErr } = await supabase
        .from('trip_offers')
        .delete()
        .neq('status', 'pending')
        .lt('created_at', offerCutoff);

      if (offerErr) {
        console.error('[cleanup] trip_offers purge failed:', offerErr.message);
      }

      // Remove trip_status_history entries older than 90 days.
      // They exist for audit/analytics — 90 days is sufficient retention.
      const { error: histErr } = await supabase
        .from('trip_status_history')
        .delete()
        .lt('changed_at', historyCutoff);

      if (histErr) {
        console.error('[cleanup] trip_status_history purge failed:', histErr.message);
      }

    } catch (err) {
      console.error('[cleanup] unexpected error:', err);
    }
  }

  // Run one cycle immediately on startup so a freshly-deployed backend
  // cleans up any backlog without waiting 30 minutes.
  runCleanup();
  return setInterval(runCleanup, CLEANUP_INTERVAL_MS);
}

// A single recovery path handles timeouts, declined offers, a restart between
// rounds and trips with no candidates. Database locks also cover other servers.
export function startDispatchPoller(): ReturnType<typeof setInterval> {
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const cutoff = new Date(Date.now() - 2 * POLLER_INTERVAL_MS).toISOString();
      const { data, error } = await supabase.from('trips').select('id')
        .in('status', ['requested', 'dispatching'])
        .lt('created_at', cutoff).order('created_at');
      if (error) throw error;

      // Bound the number of simultaneous ranking queries per process.
      const trips = data ?? [];
      for (let i = 0; i < trips.length; i += 8) {
        await Promise.all(trips.slice(i, i + 8).map(({ id }) =>
          dispatchTrip(id).catch(err => console.error('[dispatch-poller]', id, err))
        ));
      }
    } catch (err) {
      console.error('[dispatch-poller] unexpected error:', err);
    } finally {
      running = false;
    }
  }, POLLER_INTERVAL_MS);
}
