import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb } from './fake-db.js';
import { buildPromotion, createPromotion, listPromotions, changePromotion, resolveTarget } from '../netlify/lib/ebay-discounts.js';
import { createPromotionTool } from '../netlify/lib/mcp-tools.js';

const NOW = Date.parse('2026-12-15T12:00:00Z');
const END = '2026-12-22T12:00:00Z';
const IMG = 'https://i.ebayimg.com/images/g/x/s-l225.jpg';
const b = (spec) => buildPromotion({ endsAt: END, target: { type: 'all' }, ...spec }, { now: NOW, image: IMG });
const U = 'u1';
const listing = (id, price, extra = {}) => ({ user_id: U, item_id: id, title: `Card ${id}`, price, status: 'Active', listing_type: 'FixedPriceItem', image_url: IMG, ...extra });
const res = (status, body, headers = {}) => new Response(body == null ? null : JSON.stringify(body), { status, headers });

test('order discount: spend $50 get 10% off, on all listings except some', () => {
  const r = buildPromotion({ kind: 'order', min: { amount: 50 }, off: { pct: 10 }, endsAt: END, target: { type: 'all', exclude: ['9', '8'] } }, { now: NOW, image: IMG });
  assert.equal(r.path, 'item_promotion');
  assert.equal(r.body.promotionType, 'ORDER_DISCOUNT');
  assert.deepEqual(r.body.discountRules, [{ discountSpecification: { minAmount: { value: '50', currency: 'USD' } }, discountBenefit: { percentageOffOrder: '10' } }]);
  assert.deepEqual(r.body.inventoryCriterion, { inventoryCriterionType: 'INVENTORY_ANY', ruleCriteria: { excludeListingIds: ['9', '8'] } });
  assert.equal(r.body.startDate, '2026-12-15T12:02:00Z');
  assert.equal(r.body.promotionImageUrl, 'https://i.ebayimg.com/images/g/x/s-l1600.jpg');
  assert.ok(r.body.description.length <= 50);
  assert.match(r.summary, /10% off the order when they spend \$50\+\. On all your listings except 2 listings/);
});

test('order discount: buy 3+ get $5 off; eBay amounts enforced', () => {
  const r = b({ kind: 'order', min: { quantity: 3 }, off: { amount: 5 } });
  assert.deepEqual(r.body.discountRules[0], { discountSpecification: { minQuantity: 3 }, discountBenefit: { amountOffOrder: { value: '5', currency: 'USD' } } });
  assert.throws(() => b({ kind: 'order', min: { amount: 51 }, off: { pct: 10 } }), /minimum spend must be one of eBay's amounts/);
  assert.throws(() => b({ kind: 'order', min: { amount: 50 }, off: { amount: 11 } }), /amount off/);
  assert.throws(() => b({ kind: 'order', min: { amount: 50 }, off: { pct: 90 } }), /5% to 80%/);
});

test('buy X get Y and volume pricing', () => {
  const bogo = b({ kind: 'bogo', buy: 2, get: 1, pct: 100 });
  assert.deepEqual(bogo.body.discountRules[0], { discountSpecification: { forEachQuantity: 2, numberOfDiscountedItems: 1 }, discountBenefit: { percentageOffItem: '100' } });
  assert.match(bogo.summary, /buy 2, get 1 free/);
  const vol = b({ kind: 'volume', tiers: [{ qty: 2, pct: 5 }, { qty: 3, pct: 10 }, { qty: 4, pct: 15 }] });
  assert.equal(vol.body.promotionType, 'VOLUME_DISCOUNT');
  assert.deepEqual(vol.body.discountRules.map((r) => [r.ruleOrder, r.discountSpecification.minQuantity, r.discountBenefit.percentageOffOrder]), [[1, 1, '0'], [2, 2, '5'], [3, 3, '10'], [4, 4, '15']]);
  assert.equal(vol.body.promotionImageUrl, undefined);
  assert.equal(vol.body.applyDiscountToSingleItemOnly, false);
  assert.throws(() => b({ kind: 'volume', tiers: [{ qty: 2, pct: 10 }, { qty: 3, pct: 5 }] }), /bigger discount/);
  assert.throws(() => b({ kind: 'volume', tiers: [{ qty: 3, pct: 10 }] }), /2, 3 and 4\+/);
});

test('coupon: public and private codes, budget, cap, uses per buyer', () => {
  const c = b({ kind: 'coupon', code: 'jax-save10', off: { pct: 10 }, min: { amount: 25 }, maxDiscount: 20, budget: 300, perBuyer: 1, public: false });
  assert.equal(c.body.promotionType, 'CODED_COUPON');
  assert.deepEqual(c.body.couponConfiguration, { couponCode: 'JAX-SAVE10', couponType: 'PRIVATE_SINGLE_SELLER_COUPON', maxCouponRedemptionPerUser: 1 });
  assert.deepEqual(c.body.budget, { value: '300', currency: 'USD' });
  assert.deepEqual(c.body.discountRules[0].maxDiscountAmount, { value: '20', currency: 'USD' });
  assert.match(c.summary, /private \(you share the code\)/);
  assert.equal(b({ kind: 'coupon', code: 'SAVE10NOW', off: { pct: 10 } }).body.couponConfiguration.couponType, 'PUBLIC_SINGLE_SELLER_COUPON');
  assert.throws(() => b({ kind: 'coupon', code: 'SHORT', off: { pct: 10 } }), /8 to 15/);
  assert.throws(() => b({ kind: 'coupon', code: 'SAVE10NOW', off: { pct: 10 }, budget: 50 }), /\$100 or more/);
});

test('sale with dates on a category and price range; rule targets need a category', () => {
  const s = buildPromotion({ kind: 'sale', off: { pct: 20 }, startsAt: '2026-12-20T00:00:00Z', endsAt: '2026-12-27T00:00:00Z', target: { type: 'rule', category: 'ccg', maxPrice: 20 } }, { now: NOW, image: IMG });
  assert.equal(s.path, 'item_price_markdown');
  assert.equal(s.body.startDate, '2026-12-20T00:00:00Z');
  assert.deepEqual(s.body.selectedInventoryDiscounts[0].inventoryCriterion, { inventoryCriterionType: 'INVENTORY_BY_RULE', ruleCriteria: { selectionRules: [{ categoryIds: ['183454'], categoryScope: 'MARKETPLACE', maxPrice: { value: '20', currency: 'USD' } }] } });
  assert.match(s.summary, /trading card games listings priced up to \$20/);
  assert.throws(() => buildPromotion({ kind: 'sale', off: { pct: 20 }, endsAt: '2026-12-15T20:00:00Z', target: { type: 'rule' } }, { now: NOW, image: IMG }), /at least 24 hours/);
  assert.throws(() => b({ kind: 'sale', off: { pct: 20 } }), /needs chosen listings or a category/);
  assert.throws(() => b({ kind: 'order', min: { amount: 50 }, off: { pct: 10 }, endsAt: '2026-12-15T12:30:00Z' }), /at least an hour/);
  assert.throws(() => b({ kind: 'order', min: { amount: 50 }, off: { pct: 10 }, target: { type: 'all', exclude: Array.from({ length: 101 }, (_, i) => String(i)) } }), /at most 100/);
});

test('target: "leave out cards over $20" becomes ids; unknown listings are refused', async () => {
  const db = fakeDb({ ebay_listings: [listing('1', 10), listing('2', 25), listing('3', 40), listing('4', 5, { status: 'Ended' })] });
  const all = await resolveTarget(db, U, { type: 'all', excludeOver: 20 });
  assert.deepEqual(all.target.exclude.sort(), ['2', '3']);
  const some = await resolveTarget(db, U, { type: 'listings', itemIds: ['1', '4', 'x'] });
  assert.deepEqual(some.target.itemIds, ['1']);
  assert.equal(some.refused.length, 2);
});

test('create: sends to eBay, saves it, and a sale on chosen listings shows on the rows', async () => {
  const db = fakeDb({ ebay_listings: [listing('1', 10), listing('2', 25)], ebay_discounts: [], ebay_sales: [] });
  const calls = [];
  const fetchImpl = async (url, o) => { calls.push({ url: String(url), body: JSON.parse(o.body) }); return res(201, null, { Location: 'https://api.ebay.com/sell/marketing/v1/item_price_markdown/S5@EBAY_US' }); };
  const out = await createPromotion({ db, userId: U, token: 't', fetchImpl, now: NOW }, { kind: 'sale', off: { pct: 15 }, endsAt: END, target: { type: 'listings', itemIds: ['1', '2'] } });
  assert.equal(out.id, 'S5');
  assert.ok(calls[0].url.endsWith('/item_price_markdown'));
  assert.equal(db.tables.ebay_discounts[0].type, 'MARKDOWN_SALE');
  assert.equal(db.tables.ebay_sales[0].pct, 15);
  assert.equal(db.tables.ebay_listings[1].sale_id, 'S5');
});

test('create: eBay Store and taken coupon codes read plainly', async () => {
  const db = fakeDb({ ebay_listings: [listing('1', 10)], ebay_discounts: [] });
  const store = async () => res(400, { errors: [{ errorId: 38204, message: 'Seller is not eligible for promotions' }] });
  await assert.rejects(createPromotion({ db, userId: U, token: 't', fetchImpl: store, now: NOW }, { kind: 'order', min: { amount: 50 }, off: { pct: 10 }, endsAt: END, target: { type: 'all' } }), /eBay Store/);
  const taken = async () => res(409, { errors: [{ message: 'The coupon code already exists.' }] });
  await assert.rejects(createPromotion({ db, userId: U, token: 't', fetchImpl: taken, now: NOW }, { kind: 'coupon', code: 'SAVE10NOW', off: { pct: 10 }, endsAt: END, target: { type: 'all' } }), /already taken/);
  assert.equal(db.tables.ebay_discounts.length, 0);
});

test('list and change: all promotions, pause, end a running one, cancel a scheduled one', async () => {
  const db = fakeDb({ ebay_discounts: [{ user_id: U, promotion_id: 'P1', summary: 'Order discount: …' }], ebay_listings: [], ebay_sales: [] });
  const calls = [];
  const fetchImpl = async (url, o = {}) => {
    const u = String(url); calls.push(`${o.method || 'GET'} ${u.replace('https://api.ebay.com/sell/marketing/v1', '')}${o.body ? ' ' + o.body : ''}`);
    if (u.includes('/promotion?')) return res(200, { promotions: [
      { promotionId: 'P1@EBAY_US', name: 'Spend 50', promotionType: 'ORDER_DISCOUNT', promotionStatus: 'RUNNING', startDate: '2026-12-10T00:00:00Z', endDate: '2026-12-30T00:00:00Z' },
      { promotionId: 'C2@EBAY_US', name: 'Coupon', promotionType: 'CODED_COUPON', promotionStatus: 'SCHEDULED', startDate: '2026-12-20T00:00:00Z', endDate: '2026-12-30T00:00:00Z', couponCode: 'SAVE10NOW' }] });
    if (u.endsWith('/item_promotion/P1%40EBAY_US') && !o.method) return res(200, { promotionId: 'P1@EBAY_US', promotionHref: 'x', promotionType: 'ORDER_DISCOUNT', promotionStatus: 'RUNNING', startDate: '2026-12-10T00:00:00Z', endDate: '2026-12-30T00:00:00Z', name: 'Spend 50', discountRules: [] });
    if (u.endsWith('/item_promotion/C2%40EBAY_US') && !o.method) return res(200, { promotionStatus: 'SCHEDULED' });
    return res(204);
  };
  const ctx = { db, userId: U, token: 't', fetchImpl, now: NOW };
  const list = await listPromotions(ctx);
  assert.deepEqual(list.map((p) => [p.id, p.made_in_carddesk, p.coupon_code]), [['C2', false, 'SAVE10NOW'], ['P1', true, null]]);
  assert.equal((await changePromotion(ctx, { id: 'P1', type: 'ORDER_DISCOUNT', action: 'pause' })).status, 'PAUSED');
  assert.ok(calls.includes('POST /promotion/P1%40EBAY_US/pause'));
  const end = await changePromotion(ctx, { id: 'P1', type: 'ORDER_DISCOUNT', action: 'end' });
  assert.equal(end.ends_at, '2026-12-15T12:05:00Z');
  const put = calls.find((c) => c.startsWith('PUT'));
  assert.ok(put.includes('"promotionStatus":"SCHEDULED"') && !put.includes('promotionHref') && !put.includes('promotionId'));
  assert.equal((await changePromotion(ctx, { id: 'C2', type: 'CODED_COUPON', action: 'end' })).status, 'DELETED');
  await assert.rejects(changePromotion(ctx, { id: 'S1', type: 'MARKDOWN_SALE', action: 'pause' }), /doesn't pause sales/);
});

test('connector: create_promotion shows the summary and needs a yes', async () => {
  const db = fakeDb({ ebay_listings: [listing('1', 10)], ebay_discounts: [] });
  let sent = 0;
  const ctx = { db, userId: U, getToken: async () => 't', deps: { fetchImpl: async () => { sent++; return res(201, null, { Location: '/item_promotion/P9@EBAY_US' }); } } };
  const spec = { kind: 'order', min_spend: 50, percent_off: 10, ends_at: END, target: 'all', leave_out_over: 20 };
  await assert.rejects(createPromotionTool(ctx, spec), (e) => /Order discount: 10% off the order when they spend \$50\+/.test(e.message) && /user_confirmed=true/.test(e.message));
  assert.equal(sent, 0);
  const out = await createPromotionTool(ctx, { ...spec, user_confirmed: true });
  assert.equal(out.id, 'P9');
});
