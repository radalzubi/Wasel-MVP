const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerHooks } = require('node:module');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { checkMobile, verifyRelease } = require('./check-mobile.cjs');

const valid = {
  EXPO_PUBLIC_API_URL: 'https://api.invalid',
  EXPO_PUBLIC_SUPABASE_URL: 'https://db.invalid',
  EXPO_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_fixture',
  GOOGLE_MAPS_API_KEY: 'local-fixture',
};

test('store builds reject missing or placeholder settings and private keys', () => {
  const jwt = role => 'header.' + Buffer.from(JSON.stringify({ role })).toString('base64url') + '.sig';
  checkMobile(valid);
  checkMobile({ ...valid, EXPO_PUBLIC_SUPABASE_ANON_KEY: jwt('anon') });
  for (const name of Object.keys(valid)) assert.throws(() => checkMobile({ ...valid, [name]: '' }));
  for (const value of ['http://api.invalid', 'https://127.0.0.1', 'https://user:pwd@api.invalid']) {
    assert.throws(() => checkMobile({ ...valid, EXPO_PUBLIC_API_URL: value }), /HTTPS/);
  }
  for (const value of [jwt('service_role'), 'sb_secret_fixture', '<SUPABASE_ANON_KEY>', 'bad.jwt.signature']) {
    assert.throws(() => checkMobile({ ...valid, EXPO_PUBLIC_SUPABASE_ANON_KEY: value }),
      error => !error.message.includes(value));
  }
  assert.throws(() => checkMobile({ ...valid, GOOGLE_MAPS_API_KEY: '<GOOGLE_MAPS_API_KEY>' }));
});

for (const app of ['rider', 'driver']) {
  test(app + ' build profiles inherit keys and check before installation', () => {
    const pkg = require('../' + app + '/package.json');
    assert.equal(pkg.scripts['eas-build-pre-install'], 'node ../scripts/check-mobile.cjs');
    for (const profile of Object.values(require('../' + app + '/eas.json').build)) {
      assert.match(profile.node, /^24\./);
      assert.ok(['production', 'development', 'preview'].includes(profile.environment));
      for (const name of Object.keys(valid)) assert.equal(profile.env?.[name], undefined);
    }
  });

  test(app + ' Metro resolver round-trips Arabic deep links through Expo Router’s query parser', () => {
    const resolve = require('../' + app + '/metro.config.js').resolver.resolveRequest;
    const parser = require.resolve('query-string', { paths: [require.resolve('../' + app + '/package.json')] });
    delete require.cache[parser];
    const hooks = registerHooks({
      resolve(name, context, next) {
        if (name !== 'decode-uri-component') return next(name, context);
        const result = resolve({
          originModulePath: fileURLToPath(context.parentURL),
          resolveRequest: () => null,
        }, name, 'ios');
        if (!result) return next(name, context);
        return { url: pathToFileURL(result.filePath).href, shortCircuit: true };
      },
    });
    try {
      const query = require(parser);
      const destination = 'عمّان + ١٢ / مجمع';
      assert.equal(query.parse(query.stringify({ destination })).destination, destination);
      assert.equal(query.parse('label=100%').label, '100%');
    } finally {
      hooks.deregister();
      delete require.cache[parser];
    }
  });
}

test('release contacts only the selected API probes without sending any keys', async () => {
  const urls = [];
  await verifyRelease(valid, async (url, options) => {
    urls.push(url);
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers, undefined);
    assert.equal(options.body, undefined);
    return Response.json({ status: url.endsWith('/health') ? 'ok' : 'ready', waitlistMode: false });
  });
  assert.deepEqual(urls, ['https://api.invalid/health', 'https://api.invalid/ready']);
});

test('missing origins, retired services, redirects and incorrect modes prevent release', async () => {
  for (const origin of ['', 'https://api.invalid/?id=1', 'https://api.invalid/staging', 'https://api.invalid/']) {
    await assert.rejects(verifyRelease({ ...valid, EXPO_PUBLIC_API_URL: origin }, assert.fail), /HTTPS/);
  }
  for (const response of [
    () => new Response('Application not found', { status: 404 }),
    () => new Response('Maintenance', { status: 503 }),
    () => new Response('<html>Welcome</html>'),
    () => Response.redirect('https://other.invalid'),
    () => Response.json({ status: 'ok', waitlistMode: true }),
    () => { throw new Error('connection unavailable'); },
  ]) {
    await assert.rejects(verifyRelease(valid, response), /health/);
  }
  await assert.rejects(
    verifyRelease(valid, () => Response.json({ status: 'ok', waitlistMode: false })),
    /ready/,
  );
});
