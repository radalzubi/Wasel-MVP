import { supabaseAdmin } from './supabase';

// Both migration 016 functions look up a non-null primary key *first*. A null
// trip ID cannot match a row. Expecting the specific closed response also checks
// the PostgREST schema cache, RPC signatures and the service role's grants.
export async function canServe(waitlistOnly: boolean): Promise<boolean> {
  const signal = AbortSignal.timeout(2500);
  try {
    if (waitlistOnly) {
      const result = await supabaseAdmin.from('waitlist')
        .select('id,email', { head: true }).limit(1).abortSignal(signal);
      return result.error === null;
    }
    const replies = await Promise.all([
      supabaseAdmin.rpc('advance_dispatch', { p_trip_id: null, p_driver_id: null, p_score: null })
        .abortSignal(signal),
      supabaseAdmin.rpc('accept_trip_offer', { p_trip_id: null, p_driver_id: null })
        .abortSignal(signal),
    ]);
    return replies.every(({ data, error }) => error === null && data?.state === 'closed');
  } catch {
    return false;
  }
}

// Cache one probe per process so public health requests never multiply queries.
// Recheck more quickly at boot and after an outage. Do not overlap probes.
export function monitorReadiness(waitlistOnly: boolean, startWorkers: () => () => void) {
  let healthy = false;
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopWorkers: (() => void) | undefined;
  let lastResult: boolean | undefined;

  async function tick(): Promise<void> {
    const ready = await canServe(waitlistOnly);
    if (stopping) return;
    if (ready !== lastResult) {
      if (ready) console.log('[ready] dependencies available');
      else console.warn(waitlistOnly
        ? '[ready] cannot read waitlist schema'
        : '[ready] check database access and both migration 016 functions');
      lastResult = ready;
    }
    healthy = ready;
    if (ready && !waitlistOnly) stopWorkers ??= startWorkers();
    if (!ready) {
      stopWorkers?.();
      stopWorkers = undefined;
    }
    timer = setTimeout(tick, ready ? 15000 : 2000);
  }
  void tick();
  return {
    ready: () => healthy,
    stop() {
      healthy = false;
      stopping = true;
      clearTimeout(timer);
      stopWorkers?.();
    },
  };
}
