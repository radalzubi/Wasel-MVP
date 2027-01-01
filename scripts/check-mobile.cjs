// Runs in EAS before dependencies are installed. Never include key values in errors.
function checkMobile(env) {
  for (const name of ['EXPO_PUBLIC_API_URL', 'EXPO_PUBLIC_SUPABASE_URL']) {
    const url = URL.parse(env[name]);
    if (!url || url.protocol !== 'https:' || url.username || url.password ||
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

if (require.main === module) checkMobile(process.env);
module.exports = { checkMobile };
