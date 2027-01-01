'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { localService, waitFor } = require('./local-service');
const { verifyApi } = require('../../scripts/check-mobile.cjs');

test('a missing acceptance RPC keeps the service closed until the migration is available', async t => {
  const calls = [];
  let migrated = false;
  const api = await localService(t, (req,res) => {
    let body = '';
    req.on('data', b => { body += b; });
    req.on('end', () => {
      calls.push({ path: req.url, body });
      if (req.url.endsWith('/accept_trip_offer') && !migrated) {
        res.writeHead(404).end('{"message":"RPC unavailable"}');
      } else if (req.url.includes('/rpc/')) {
        res.writeHead(200).end('{"state":"closed"}');
      } else res.writeHead(200).end('[]');
    });
  });
  await waitFor(() => calls.length >= 2, 'the readiness probe');
  assert.equal((await api('/health')).status, 200);
  assert.equal((await api('/ready')).status, 503);
  await assert.rejects(verifyApi('', false, api), /ready/);
  assert.equal((await api('/api/trips', {method:'POST'})).status, 503);
  assert.deepEqual(calls.map(c => c.path).sort(), [
    '/rest/v1/rpc/accept_trip_offer', '/rest/v1/rpc/advance_dispatch',
  ]);
  for (const call of calls) assert.equal(JSON.parse(call.body).p_trip_id, null);
  migrated = true;
  await waitFor(async () => (await api('/ready')).ok, 'recovery without a restart');
  await verifyApi('', false, api);
  assert.equal((await api('/api/trips', {method:'POST'})).status, 401);
});

test('the waitlist starts without dispatch and gates operational routes', async t => {
  const calls = [];
  const api = await localService(t, (req,res) => {
    calls.push([req.method, req.url]);
    res.writeHead(200).end();
  }, true);
  await waitFor(async () => (await api('/ready')).ok, 'the waitlist');
  await assert.rejects(verifyApi('', false, api), /waitlist/);
  await verifyApi('', true, api);
  assert.equal((await api('/api/drivers/me')).status, 503);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0],'HEAD');
  assert.match(calls[0][1],/^\/rest\/v1\/waitlist\?/);
});
