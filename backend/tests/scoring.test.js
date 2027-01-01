const test = require('node:test');
const assert = require('node:assert/strict');
const { bmpScore } = require('../dist/dispatch/scoring');

const driver = {
  id: 'silver', subscription_tier: 1, average_rating: 5,
  idle_time_minutes: 24, activity_score: 0.5,
};

test('reproduces the Silver vs Gold example in the walkthrough', () => {
  assert.equal(bmpScore(driver, 1.4).toFixed(3), '0.685');
  assert.equal(bmpScore({ ...driver, subscription_tier: 2 }, 3).toFixed(3), '0.725');
});

test('clock skew cannot penalize a newly available driver', () => {
  assert.equal(bmpScore({ ...driver, idle_time_minutes: -10 }, 1),
               bmpScore({ ...driver, idle_time_minutes: 0 }, 1));
});

test('activity, idle time and rating cap at the documented maximum', () => {
  const top = { ...driver, subscription_tier: 3, idle_time_minutes: 60, average_rating: 6, activity_score: 2 };
  assert.ok(Math.abs(bmpScore(top, 0) - 1) < 1e-12);
});
