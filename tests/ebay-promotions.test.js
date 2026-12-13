import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb } from './fake-db.js';
import { promoteListings, unpromoteListings, syncPromoted, startSale, endSale, listSales, adRate, STORE_NEEDED } from '../netlify/lib/ebay-promotions.js';
import { promoteListingsTool, startSaleTool } from '../netlify/lib/mcp-tools.js';

const U = 'u1';
const listing = (id, extra = {}) => ({ user_id: U, item_id: id, title: `Card ${id}`, price: 10, status: 'Active', listing_type: 'FixedPriceItem', image_url: `https://i.ebayimg.com/images/g/x/s-l500.jpg`, ...extra });
const res = (status, body, headers = {}) => new Response(body == null ? null : JSON.stringify(body), { status, headers });

// A fake eBay Marketing API that records calls.
function fakeEbay(handler) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const call = { url: String(url), method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null };
    calls.push(call);
    return handler(call);
  };
  return { calls, fetchImpl };
}

test('ad rate: 2 to 100 with one decimal', () => {
  assert.equal(adRate('4.25'), 4.3);
  assert.equal(adRate(5), 5);
  assert.throws(() => adRate(1.5), /between 2% and 100%/);
  assert.throws(() => adRate('x'));
});

test('promote: creates a campaign once, adds ads, and updates an ad that already exists', async () => {
  const db = fakeDb({ ebay_accounts: [{ user_id: U }], ebay_listings: [listing('1'), listing('2'), listing('3', { status: 'Ended' })] });
  const eb = fakeEbay((c) => {
    if (c.url.endsWith('/ad_campaign') && c.method === 'POST') return res(201, null, { Location: 'https://api.ebay.com/sell/marketing/v1/ad_campaign/C9' });
    if (c.url.endsWith('/bulk_create_ads_by_listing_id')) return res(207, { responses: [
      { listingId: '1', statusCode: 201, adId: 'a1' },
      { listingId: '2', statusCode: 400, errors: [{ errorId: 35036, message: 'The ad already exists.' }] },
    ] });
    if (c.url.endsWith('/bulk_update_ads_bid_by_listing_id')) return res(200, { responses: [{ listingId: '2', statusCode: 200 }] });
    return res(500, {});
  });
  const out = await promoteListings({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl }, { itemIds: ['1', '2', '3'], rate: 6 });
  assert.equal(out.changed, 2);
  assert.equal(out.results.find((r) => r.item_id === '3').ok, false);
  assert.equal(db.tables.ebay_accounts[0].promo_campaign_id, 'C9');
  const create = eb.calls.find((c) => c.url.endsWith('/bulk_create_ads_by_listing_id'));
  assert.ok(create.url.includes('/ad_campaign/C9/'));
  assert.deepEqual(create.body.requests, [{ listingId: '1', bidPercentage: '6.0' }, { listingId: '2', bidPercentage: '6.0' }]);
  assert.equal(db.tables.ebay_listings[0].promo_rate, 6);
  assert.equal(db.tables.ebay_listings[1].promo_rate, 6);
  assert.equal(db.tables.ebay_listings[2].promo_rate, undefined);

  // Second time: the stored campaign is reused (no new campaign).
  const before = eb.calls.filter((c) => c.url.endsWith('/ad_campaign')).length;
  await promoteListings({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl }, { itemIds: ['1'], rate: 3 });
  assert.equal(eb.calls.filter((c) => c.url.endsWith('/ad_campaign')).length, before);
});

test('promote: a missing permission reads as reconnect, and nothing is marked promoted', async () => {
  const db = fakeDb({ ebay_accounts: [{ user_id: U, promo_campaign_id: 'C1' }], ebay_listings: [listing('1')] });
  const eb = fakeEbay(() => res(403, { errors: [{ message: 'Insufficient permissions to fulfill the request.' }] }));
  const out = await promoteListings({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl }, { itemIds: ['1'], rate: 5 });
  assert.equal(out.changed, 0);
  assert.match(out.results[0].error, /reconnect eBay/);
  assert.equal(db.tables.ebay_listings[0].promo_rate, undefined);
});

test('unpromote: removes ads, and a listing with no ad counts as off', async () => {
  const db = fakeDb({ ebay_accounts: [{ user_id: U, promo_campaign_id: 'C1' }], ebay_listings: [listing('1', { promo_rate: 5 }), listing('2', { promo_rate: 5 })] });
  const eb = fakeEbay(() => res(207, { responses: [{ listingId: '1', statusCode: 200 }, { listingId: '2', statusCode: 404, errors: [{ message: 'Ad not found' }] }] }));
  const out = await unpromoteListings({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl }, { itemIds: ['1', '2'] });
  assert.equal(out.changed, 2);
  assert.ok(eb.calls[0].url.endsWith('/ad_campaign/C1/bulk_delete_ads_by_listing_id'));
  assert.equal(db.tables.ebay_listings[0].promo_rate, null);
});

test('sync: reads ads from eBay pages and sets rates', async () => {
  const db = fakeDb({ ebay_accounts: [{ user_id: U, promo_campaign_id: 'C1' }], ebay_listings: [listing('1'), listing('2', { promo_rate: 4 }), listing('3')] });
  const eb = fakeEbay((c) => (c.url.includes('offset=500')
    ? res(200, { ads: [{ listingId: '3', bidPercentage: '2.5' }] })
    : res(200, { ads: [{ listingId: '1', bidPercentage: '7.0' }], next: 'https://api.ebay.com/sell/marketing/v1/ad_campaign/C1/ad?limit=500&offset=500' })));
  const out = await syncPromoted({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl });
  assert.equal(out.promoted, 2);
  assert.deepEqual(db.tables.ebay_listings.map((l) => l.promo_rate), [7, null, 2.5]);
});

test('sale: starts a markdown with the right body, saves it, and marks the listings', async () => {
  const now = Date.parse('2026-12-13T12:00:00Z');
  const db = fakeDb({ ebay_listings: [listing('1'), listing('2', { listing_type: 'Chinese' }), listing('3')], ebay_sales: [] });
  const eb = fakeEbay(() => res(201, null, { Location: 'https://api.ebay.com/sell/marketing/v1/item_price_markdown/P77@EBAY_US' }));
  const out = await startSale({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl, now }, { itemIds: ['1', '2', '3'], pct: 15, days: 7 });
  assert.equal(out.started, true);
  assert.equal(out.sale.id, 'P77');
  assert.match(out.results.find((r) => r.item_id === '2').error, /auction/);
  const body = eb.calls[0].body;
  assert.equal(body.startDate, '2026-12-13T12:02:00Z');
  assert.equal(body.endDate, '2026-12-20T12:02:00Z');
  assert.equal(body.promotionImageUrl, 'https://i.ebayimg.com/images/g/x/s-l1600.jpg');
  assert.equal(body.selectedInventoryDiscounts[0].discountBenefit.percentageOffItem, '15');
  assert.deepEqual(body.selectedInventoryDiscounts[0].inventoryCriterion.listingIds, ['1', '3']);
  assert.ok(body.description.length <= 50);
  assert.equal(db.tables.ebay_sales[0].promotion_id, 'P77');
  assert.equal(db.tables.ebay_listings[0].sale_pct, 15);
  assert.equal(db.tables.ebay_listings[1].sale_pct, undefined);

  // The same listings can't go into a second sale while this one runs.
  const again = await startSale({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl, now }, { itemIds: ['1'], pct: 20, days: 3 });
  assert.equal(again.started, false);
  assert.match(again.results[0].error, /already in a 15% sale/);

  const sales = await listSales({ db, userId: U, now });
  assert.equal(sales[0].status, 'scheduled');
});

test('sale: eBay Store requirement and bad numbers', async () => {
  const db = fakeDb({ ebay_listings: [listing('1')], ebay_sales: [] });
  const eb = fakeEbay(() => res(400, { errors: [{ errorId: 38204, message: 'Seller is not eligible for promotions. 38204' }] }));
  const out = await startSale({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl }, { itemIds: ['1'], pct: 10, days: 3 });
  assert.equal(out.started, false);
  assert.equal(out.error, STORE_NEEDED);
  assert.equal(db.tables.ebay_sales.length, 0);
  await assert.rejects(startSale({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl }, { itemIds: ['1'], pct: 90, days: 3 }), /5% to 80%/);
  await assert.rejects(startSale({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl }, { itemIds: ['1'], pct: 10, days: 60 }), /1 to 45 days/);
});

test('end sale: a scheduled sale is deleted, a running one gets an earlier end (24h minimum)', async () => {
  const start = Date.parse('2026-12-13T12:02:00Z');
  const sale = (id) => ({ user_id: U, promotion_id: id, name: 'x', pct: 15, item_ids: ['1'], starts_at: '2026-12-13T12:02:00Z', ends_at: '2026-12-20T12:02:00Z', body: { name: 'x', endDate: '2026-12-20T12:02:00Z' } });
  const db = fakeDb({ ebay_listings: [listing('1', { sale_id: 'A', sale_pct: 15, sale_ends_at: '2026-12-20T12:02:00Z' })], ebay_sales: [sale('A'), sale('B')] });
  const eb = fakeEbay(() => res(204, null));

  const a = await endSale({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl, now: start - 60_000 }, { saleId: 'A' });
  assert.equal(a.ended, true);
  assert.equal(eb.calls[0].method, 'DELETE');
  assert.ok(eb.calls[0].url.endsWith('/item_price_markdown/B'.replace('B', 'A%40EBAY_US')));
  assert.equal(db.tables.ebay_listings[0].sale_id, null);

  const b = await endSale({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl, now: start + 3600_000 }, { saleId: 'B' });
  assert.equal(b.ended, true);
  assert.equal(eb.calls[1].method, 'PUT');
  assert.equal(eb.calls[1].body.endDate, '2026-12-14T12:03:00Z');
  assert.equal(eb.calls[1].body.promotionStatus, 'SCHEDULED');
  assert.match(b.note, /24 hours/);

  await assert.rejects(endSale({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl }, { saleId: 'nope' }), /isn't one CardDesk started/);
});

test('connector tools need the user\'s yes, and all_live picks every live listing', async () => {
  const db = fakeDb({ ebay_accounts: [{ user_id: U, promo_campaign_id: 'C1' }], ebay_listings: [listing('1'), listing('2'), listing('3', { status: 'Ended' })], ebay_sales: [] });
  const eb = fakeEbay((c) => res(200, { responses: c.body.requests.map((r) => ({ listingId: r.listingId, statusCode: 201 })) }));
  const ctx = { db, userId: U, getToken: async () => 't', deps: { fetchImpl: eb.fetchImpl } };
  await assert.rejects(promoteListingsTool(ctx, { all_live: true, ad_rate: 5 }), /user_confirmed=true/);
  await assert.rejects(startSaleTool(ctx, { item_ids: ['1'], percent_off: 10, days: 3 }), /user_confirmed=true/);
  assert.equal(eb.calls.length, 0);
  const out = await promoteListingsTool(ctx, { all_live: true, ad_rate: 5, user_confirmed: true });
  assert.equal(out.changed, 2);
  const off = await promoteListingsTool(ctx, { item_ids: ['1'], ad_rate: 'off', user_confirmed: true });
  assert.equal(off.changed, 1);
  assert.equal(db.tables.ebay_listings[0].promo_rate, null);
});
