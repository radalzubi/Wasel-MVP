'use strict';
const http = require('node:http');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { localService, waitFor } = require('./local-service');

const ids = {
  rider: '11111111-1111-4111-8111-111111111111',
  driver: '22222222-2222-4222-8222-222222222222',
};

test('double booking, dispatch, acceptance, two-sided recovery and completion', {timeout:30000}, async t => {
  const port = Number(process.env.WASEL_FIXTURE_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const rest = path => fetch('http://127.0.0.1:' + port + '/' + path).then(r => {
    assert.equal(r.status,200);
    return r.json();
  });
  const heldCounts = [];
  const api = await localService(t, (req,res) => {
    // Only Auth is stubbed. The Supabase client talks to real PostgREST and
    // PostgreSQL for all database operations, including both dispatch RPCs.
    if (req.url === '/auth/v1/user') {
      const role = req.headers.authorization?.split(' ')[1];
      if (!Object.hasOwn(ids,role)) return res.writeHead(401).end();
      return res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({
        id: ids[role], app_metadata: {role},
      }));
    }
    if (!req.url.startsWith('/rest/v1/')) return res.writeHead(404).end();
    const path = req.url.slice('/rest/v1'.length);
    const headers = {...req.headers};
    for (const key of ['authorization','apikey','host','connection']) delete headers[key];
    const upstream = http.request({host:'127.0.0.1',port,path,method:req.method,headers}, response => {
      const deliver = () => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      };
      // Release both active-trip counts only after both see zero. This forces
      // the database constraint to arbitrate even on single-core CI runners.
      if (req.method === 'HEAD' && path.startsWith('/trips?') && heldCounts.length < 2) {
        heldCounts.push(deliver);
        if (heldCounts.length === 2) heldCounts.forEach(send => send());
      } else deliver();
    });
    upstream.on('error', () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  await waitFor(async () => (await api('/ready')).ok, 'dispatch schema');
  const call = (who, method, resource, data) => api('/api/' + resource, {
    method, headers:{ authorization:'Bearer '+who,'Content-Type':'application/json' },
    body:JSON.stringify(data),
  });
  async function ok(...args) {
    const res = await call(...args);
    const body = await res.json();
    assert.equal(res.status,200,JSON.stringify(body));
    return body;
  }
  await ok('driver','PATCH','drivers/location',{lat:31.951,lng:35.91});
  await ok('driver','PATCH','drivers/status',{is_online:true});
  const request = { pickup_lat:31.95,pickup_lng:35.91,dropoff_lat:31.96,dropoff_lng:35.92 };
  const pair = await Promise.all([1,2].map(() => call('rider','POST','trips',request)));
  assert.equal(heldCounts.length,2);
  assert.deepEqual(pair.map(r => r.status).sort(),[201,409]);
  const {tripId} = await pair.find(r => r.status === 201).json();
  await waitFor(async () => {
    const offers = await rest('trip_offers?status=eq.pending&select=trip_id,driver_id');
    if (!offers.length) return false;
    assert.deepEqual(offers,[{trip_id:tripId,driver_id:ids.driver}]);
    return true;
  },'committed offer');
  const trip = 'trips/' + tripId;
  assert.equal((await ok('driver','POST',trip+'/accept')).status,'accepted');
  assert.equal((await call('rider','POST',trip+'/status',{status:'completed'})).status,403);
  for (const status of ['accepted','en_route','arrived','in_progress','completed']) {
    if (status !== 'accepted') await ok('driver','POST',trip+'/status',{status});
    assert.equal((await ok('rider','GET',trip)).status,status);
    const rider = await ok('rider','GET','trips/active');
    const driver = await ok('driver','GET','trips/driver-active');
    if (status === 'completed') {
      assert.equal(rider,null);
      assert.equal(driver,null);
    } else {
      for (const live of [rider,driver]) {
        assert.equal(live.id,tripId);
        assert.equal(live.status,status);
      }
    }
  }
  assert.deepEqual(await rest('drivers?select=is_available'),[{is_available:true}]);
  assert.deepEqual(await rest('trip_offers?select=status'),[{status:'accepted'}]);
  assert.deepEqual(await rest('trips?select=status'),[{status:'completed'}]);
});
