'use strict';

const { spawn } = require('node:child_process');
const { once } = require('node:events');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const path = require('node:path');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');

async function waitFor(check, label, ms = 8000) {
  const deadline = Date.now() + ms;
  do {
    if (await check()) return;
    await delay(60);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + label);
}

// No inherited secrets or .env. The only upstream is the loopback fixture.
async function localService(t, gateway, waitlist = false) {
  const upstream = http.createServer(gateway);
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const cwd = mkdtempSync(path.join(tmpdir(), 'wasel-api-'));
  const child = spawn(process.execPath, [path.resolve(__dirname, '../dist/index.js')], {
    cwd,
    env: {
      NODE_ENV: 'production', PORT: '0', BIND_ADDRESS: '127.0.0.1',
      WAITLIST_MODE: String(waitlist), ALLOWED_ORIGINS: 'https://example.invalid',
      SUPABASE_URL: 'http://127.0.0.1:' + upstream.address().port,
      SUPABASE_SERVICE_ROLE_KEY: 'local-test-fixture',
    },
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', bytes => { log += bytes; });
  }
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill('SIGTERM');
      await closed;
    }
    upstream.closeAllConnections();
    upstream.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  await waitFor(() => {
    if (child.exitCode !== null) throw Error(log);
    return /running on port \d+/.test(log);
  }, 'the API listener');
  const base = 'http://127.0.0.1:' + log.match(/running on port (\d+)/)[1];
  return async (route, options) => fetch(base + route, options);
}
module.exports = { localService, waitFor };
