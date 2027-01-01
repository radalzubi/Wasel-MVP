// Runs in EAS before dependencies are installed. Never include key values in errors.
function checkMobile(env) {
  for (const name of ['EXPO_PUBLIC_API_URL', 'EXPO_PUBLIC_SUPABASE_URL']) {
    const url = URL.parse(env[name]);
    if (!url || url.protocol !== 'https:' || env[name] !== url.origin ||
        /^(localhost|127\.|0\.0\.0\.0|\[::1\])|\.example\.com$/i.test(url.hostname)) {
      throw new Error(`Set ${name} to the HTTPS service URL before shipping.`);
    }
  }

  for (const name of ['GOOGLE_MAPS_API_KEY', 'EXPO_PUBLIC_SUPABASE_ANON_KEY']) {
    const value = env[name]?.trim();
    if (!value || /[<>]|^(your[-_]|example|placeholder)/i.test(value)) {
      throw new Error(`Supply ${name} through the build environment.`);
    }
  }
  const key = env.EXPO_PUBLIC_SUPABASE_ANON_KEY.trim();
  if (key.startsWith('sb_publishable_') && key.length > 15) return;

  // Legacy anon keys are JWTs. Inspect their role solely to catch misconfiguration.
  // The server, never this build script, verifies signatures.
  const segments = key.split('.');
  let role;
  if (segments.length === 3) {
    try {
      role = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8')).role;
    } catch { /* fail with a generic message below */ }
  }
  if (role !== 'anon') throw new Error('Mobile clients require a Supabase publishable or anon key.');
}

// Only the public probes are called. A proxy landing page, a retired host and
// a deployment waiting for migration 016 must all block a signed release.
async function verifyApi(origin, waitlist, request = fetch) {
  for (const [path, status] of [['/health', 'ok'], ['/ready', 'ready']]) {
    let data;
    try {
      const response = await request(origin + path, {
        redirect: 'error', credentials: 'omit', cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      });
      if (response.status === 200) data = await response.json();
    } catch {
      throw new Error(`Wasel ${path} did not return a usable response. Check the deployed API.`);
    }
    if (data?.status !== status || data.waitlistMode !== waitlist) {
      throw new Error(`Wasel ${path} failed. Verify the deployment and expected waitlist mode.`);
    }
  }
}

async function verifyRelease(env, request = fetch) {
  checkMobile(env);
  const mode = env.EXPO_PUBLIC_WAITLIST_MODE ?? 'false';
  if (mode !== 'false' && mode !== 'true') throw new Error('Expected true or false for EXPO_PUBLIC_WAITLIST_MODE.');
  await verifyApi(env.EXPO_PUBLIC_API_URL, mode === 'true', request);
}

if (require.main === module) {
  if (process.argv.includes('--local')) require('@expo/env').load(process.cwd());
  verifyRelease(process.env).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
module.exports = { checkMobile, verifyRelease, verifyApi };
