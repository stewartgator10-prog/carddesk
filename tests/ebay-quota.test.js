// eBay call limits: read from eBay's Developer Analytics API (faked here) and set next to a selling day.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flattenLimits, readRateLimits, dailyCallPlan, headroom } from '../netlify/lib/ebay-quota.js';

const limitsJson = (calls) => ({ rateLimits: [{ apiContext: 'TradingAPI', apiName: 'TradingAPI', apiVersion: 'v1',
  resources: Object.entries(calls).map(([name, [limit, count]]) => ({ name, rates: [{ limit, count, remaining: limit - count, timeWindow: 86400, reset: '2026-12-25T08:00:00Z' }] })) }] });

test('eBay\'s limits are flattened per call name', () => {
  const rows = flattenLimits(limitsJson({ AddFixedPriceItem: [100, 40] }), 'app');
  assert.deepEqual(rows[0], { scope: 'app', api_context: 'TradingAPI', api_name: 'TradingAPI', api_version: 'v1', resource: 'AddFixedPriceItem', limit: 100, remaining: 60, used: 40, window_seconds: 86400, resets_at: '2026-12-25T08:00:00Z' });
});

test('a 13-listing day: check and publish are counted apart, Buy-2 costs three calls a listing', () => {
  const p = dailyCallPlan({ newListings: 13 });
  assert.equal(p.calls.AddFixedPriceItem, 13);
  assert.equal(p.calls.VerifyAddFixedPriceItem, 20);
  assert.equal(p.calls.ReviseFixedPriceItem, 13 + 3 + 3);
  assert.ok(p.calls.GetItem >= 26);
  assert.equal(p.total, Object.values(p.calls).reduce((a, b) => a + b, 0));
});

test('reads both views with the right token and flags a call whose limit is under twice the need', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push([url.replace('https://api.ebay.com/developer/analytics/v1_beta', ''), init.headers.Authorization]);
    if (url.endsWith('/user_rate_limit/')) return new Response('nope', { status: 403 });
    return new Response(JSON.stringify(limitsJson({ AddFixedPriceItem: [20, 13], VerifyAddFixedPriceItem: [5000, 10] })), { status: 200 });
  };
  const limits = await readRateLimits({ appToken: 'APP', userToken: 'USER', fetchImpl });
  assert.deepEqual(seen, [['/rate_limit/', 'Bearer APP'], ['/user_rate_limit/', 'Bearer USER']]);
  assert.equal(limits.app.length, 2);
  assert.match(limits.errors[0], /seller: eBay limits 403/);
  const h = headroom(limits, dailyCallPlan({ newListings: 13 }));
  const add = h.find((r) => r.call === 'AddFixedPriceItem');
  assert.deepEqual([add.limit, add.remaining_now, add.enough], [20, 7, false]);
  assert.equal(h.find((r) => r.call === 'VerifyAddFixedPriceItem').enough, true);
  assert.equal(h.find((r) => r.call === 'GetItem').limit, null);
});
