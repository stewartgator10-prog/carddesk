import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb } from './fake-db.js';
import { findWatched, sendWatcherOffers, promotionResults, ebayPromotionReport, RECONNECT } from '../netlify/lib/ebay-offers.js';
import { sendWatcherOffersTool } from '../netlify/lib/mcp-tools.js';

const U = 'u1';
const listing = (id, extra = {}) => ({ user_id: U, item_id: id, title: `Card ${id}`, price: 20, status: 'Active', listing_type: 'FixedPriceItem', watch_count: 3, ...extra });
const res = (status, body) => new Response(body == null ? null : JSON.stringify(body), { status });
function fakeEbay(handler) {
  const calls = [];
  return { calls, fetchImpl: async (url, opts = {}) => { const c = { url: String(url), method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers }; calls.push(c); return handler(c); } };
}

test('find watched: eBay ids joined with listings, most watched first, with the last offer', async () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  const db = fakeDb({ ebay_listings: [listing('1', { watch_count: 2 }), listing('2', { watch_count: 9 })],
    ebay_watcher_offers: [{ user_id: U, item_id: '1', discount_pct: 10, offer_price: 18, buyers: 2, sent_at: '2026-12-13T12:00:00Z', expires_at: '2026-12-15T12:00:00Z' }] });
  const eb = fakeEbay((c) => (c.url.includes('offset=200') ? res(200, { eligibleItems: [{ listingId: '3' }] })
    : res(200, { eligibleItems: [{ listingId: '1' }, { listingId: '2' }], next: 'https://api.ebay.com/sell/negotiation/v1/find_eligible_items?limit=200&offset=200' })));
  const out = await findWatched({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl, now });
  assert.equal(eb.calls[0].headers['X-EBAY-C-MARKETPLACE-ID'], 'EBAY_US');
  assert.deepEqual(out.listings.map((l) => l.item_id), ['2', '1', '3']);
  assert.equal(out.listings[1].last_offer.open, true);
  assert.equal(out.listings[2].title, null);   // eBay knows it, our sync doesn't yet
});

test('find watched: none (204) and a missing permission', async () => {
  const db = fakeDb({ ebay_listings: [], ebay_watcher_offers: [] });
  assert.deepEqual(await findWatched({ db, userId: U, token: 't', fetchImpl: async () => res(204) }), { count: 0, listings: [] });
  await assert.rejects(findWatched({ db, userId: U, token: 't', fetchImpl: async () => res(403, { errors: [{ message: 'Insufficient permissions' }] }) }), (e) => e.status === 409 && e.message === RECONNECT);
});

test('send offers: one call per listing, % or price, logged; bad ones refused before eBay', async () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  const db = fakeDb({ ebay_listings: [listing('1'), listing('2'), listing('3', { status: 'Ended' })], ebay_watcher_offers: [] });
  const eb = fakeEbay((c) => (c.body.offeredItems[0].listingId === '2'
    ? res(400, { errors: [{ message: 'No interested buyers are eligible for this listing.' }] })
    : res(200, { offers: [{ offerId: 'o1' }, { offerId: 'o2' }] })));
  const out = await sendWatcherOffers({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl, now }, {
    offers: [{ itemId: '1', pct: 10 }, { itemId: '2', price: 17 }, { itemId: '3', pct: 10 }, { itemId: '1', price: 19.5 }], message: ' Thanks for watching! ' });
  assert.equal(eb.calls.length, 2);   // 3 is ended; 19.50 is under 5% off
  assert.deepEqual(eb.calls[0].body, { allowCounterOffer: false, offerDuration: { unit: 'DAY', value: 2 }, offeredItems: [{ listingId: '1', quantity: 1, discountPercentage: '10' }], message: 'Thanks for watching!' });
  assert.deepEqual(eb.calls[1].body.offeredItems[0].price, { value: '17.00', currency: 'USD' });
  assert.equal(out.sent, 1); assert.equal(out.buyers, 2);
  assert.match(out.results[1].error, /no interested buyers/);
  assert.match(out.results[2].error, /not one of your live/);
  assert.match(out.results[3].error, /at least 5% off/);
  const row = db.tables.ebay_watcher_offers[0];
  assert.equal(row.offer_price, 18); assert.equal(row.buyers, 2); assert.equal(row.expires_at, '2026-12-16T12:00:00.000Z');
  await assert.rejects(sendWatcherOffers({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl }, { offers: [{ itemId: '1', pct: 3 }] }).then((r) => { if (!r.results[0].ok) throw new Error(r.results[0].error); }), /5% to 80%/);
});

test('connector: offers need the user\'s yes', async () => {
  const db = fakeDb({ ebay_listings: [listing('1')], ebay_watcher_offers: [] });
  const eb = fakeEbay(() => res(200, { offers: [{ offerId: 'o1' }] }));
  const ctx = { db, userId: U, getToken: async () => 't', deps: { fetchImpl: eb.fetchImpl } };
  await assert.rejects(sendWatcherOffersTool(ctx, { offers: [{ item_id: '1', percent_off: 10 }] }), /user_confirmed=true/);
  assert.equal(eb.calls.length, 0);
  const out = await sendWatcherOffersTool(ctx, { offers: [{ item_id: '1', percent_off: 10 }], user_confirmed: true });
  assert.equal(out.sent, 1);
});

test('results: each sale goes to the discount, the watcher offer, Promoted Listings, or none', async () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  const line = (id, item, price, sold, extra = {}) => ({ user_id: U, line_item_id: id, order_id: 'O' + id, legacy_item_id: item, title: `Card ${item}`, quantity: 1, item_price: price, ad_fees: 0, sold_at: sold, ...extra });
  const order = (id, promos = [], extra = {}) => ({ user_id: U, order_id: 'O' + id, updated_at: '2026-12-14T10:00:00Z', raw: { lineItems: [{ lineItemId: id, appliedPromotions: promos }] }, ...extra });
  const db = fakeDb({
    ebay_order_lines: [
      line('a', '1', 17, '2026-12-10T00:00:00Z'),
      line('b', '2', 18, '2026-12-13T13:00:00Z'),
      line('c', '3', 30, '2026-12-12T00:00:00Z', { ad_fees: -1.5 }),
      line('d', '4', 25, '2026-12-12T00:00:00Z'),
      line('e', '5', 40, '2026-12-12T00:00:00Z'),
      line('f', '6', 99, '2026-10-01T00:00:00Z'),    // outside 30 days
    ],
    ebay_orders: [order('a', [{ promotionId: 'P77@EBAY_US', description: '15% off', discountAmount: { value: '3.00', currency: 'USD' } }]), order('b'), order('c'), order('d'), order('e', [], { cancel_state: 'CANCELED' }), order('f')],
    ebay_watcher_offers: [{ user_id: U, item_id: '2', sent_at: '2026-12-13T12:00:00Z', expires_at: '2026-12-15T12:00:00Z', discount_pct: 10, buyers: 3 }],
    ebay_sales: [{ user_id: U, promotion_id: 'P77', name: 'x', pct: 15 }],
  });
  const r = await promotionResults({ db, userId: U, days: 30, now });
  const g = Object.fromEntries(r.groups.map((x) => [x.key, x]));
  assert.equal(g['promo:P77'].label, '15% off sale'); assert.equal(g['promo:P77'].discount, 3);
  assert.equal(g.watcher_offers.revenue, 18);
  assert.equal(g.ads.ad_fees, 1.5);
  assert.equal(g.none.sales, 1);
  assert.equal(r.groups[r.groups.length - 1].key, 'none');
  assert.equal(r.revenue, 90);     // cancelled order left out
  assert.equal(r.promoted_share, 72);
  assert.deepEqual(r.offers_sent, { listings: 1, buyers: 3 });
  assert.equal(r.orders_synced_at, '2026-12-14T10:00:00Z');
});

test('eBay discount report: amounts read, and no access becomes a note', async () => {
  const ok = await ebayPromotionReport({ token: 't', fetchImpl: async () => res(200, { promotionReports: [{ promotionId: 'P77@EBAY_US', promotionType: 'MARKDOWN_SALE', promotionSale: { value: '120.00' }, totalSale: { value: '300.00' }, numberOfOrdersSold: 4, itemsSoldQuantity: 5, totalDiscount: { value: '21.00' }, percentageSalesLift: '12.5' }] }) });
  assert.deepEqual(ok.promotions[0], { id: 'P77', type: 'MARKDOWN_SALE', sales: 120, total_sales: 300, orders: 4, items: 5, discount: 21, lift_pct: 12.5 });
  const no = await ebayPromotionReport({ token: 't', fetchImpl: async () => res(403, { errors: [{ message: 'Insufficient permissions' }] }) });
  assert.match(no.note, /Reconnect/);
});
