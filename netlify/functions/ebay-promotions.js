// netlify/functions/ebay-promotions.js
// Promotions on live eBay listings (Repricer screen; the AI connector uses the same library).
//   GET  /api/ebay-promotions                 -> { sales, demo } and refreshes which listings are promoted
//   POST { action: 'promote',   itemIds, rate }        Promoted Listings on (or new ad rate), 2-100%
//   POST { action: 'unpromote', itemIds }              Promoted Listings off
//   POST { action: 'start_sale', itemIds, pct, days, name? }  N% off for 1-45 days (needs an eBay Store)
//   POST { action: 'end_sale',  saleId }
//   GET  ?view=watchers                       -> listings with interested buyers, and the last offer sent
//   POST { action: 'send_offers', offers: [{ itemId, pct | price }], message? }   offers to interested buyers
//   GET  ?view=promotions                     -> every promotion on the account (CardDesk or Seller Hub)
//   POST { action: 'create_promotion', spec, preview? }   the builder; preview checks and summarizes only
//   POST { action: 'change_promotion', id, type, do: pause|resume|end|delete }
//   GET  ?view=results&days=30                -> which sales came from which promotion (+ eBay's discount report)
//   GET  ?view=shipping                       -> combined-shipping rules on the account + live listings by shipping policy
//   POST { action: 'save_shipping_rule', rule, preview? }   add/update/delete a rule, or { combineDays }
//   POST { action: 'apply_shipping_rules', itemIds, flatRuleId?, calcRuleId?, promo? }   up to 25 listings per call
// The screen asks the seller before calling any POST; demo mode (no eBay account) never contacts eBay.
import { getSellerContext } from '../lib/seller-adapter.js';
import { requireFeature } from '../lib/billing.js';
import { buildPromotion, createPromotion, listPromotions, changePromotion, resolveTarget } from '../lib/ebay-discounts.js';
import { findWatched, sendWatcherOffers, promotionResults, ebayPromotionReport, offerPct } from '../lib/ebay-offers.js';
import { getShippingRules, saveShippingRule, applyShippingRules, shippingGroups, buildRuleXml, MAX_APPLY } from '../lib/ebay-shipping-discounts.js';
import { promoteListings, unpromoteListings, syncPromoted, startSale, endSale, listSales, adRate, salePct, saleDays } from '../lib/ebay-promotions.js';

export const config = { path: '/api/ebay-promotions' };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const MAX_ITEMS = 500;

export default async (req) => {
  if (req.method !== 'GET' && req.method !== 'POST') return json({ error: 'Use GET or POST' }, 405);
  let body = {};
  if (req.method === 'POST') { try { body = await req.json(); } catch { return json({ error: 'Invalid JSON' }, 400); } }
  try {
    const ctx = await getSellerContext(req, { withToken: true });
    if (ctx.response) return ctx.response;
    if (ctx.reason === 'ebay_reconnect') return json({ error: ctx.error || 'Reconnect your eBay account.' }, 409);
    { const no = await requireFeature(ctx.admin, ctx.userId, 'promotions'); if (no) return no; }
    const lib = { db: ctx.admin, userId: ctx.userId, token: ctx.token };

    if (req.method === 'GET') {
      const view = new URL(req.url).searchParams.get('view');
      if (view === 'watchers') return json(ctx.connected ? { demo: false, ...await findWatched(lib) } : { demo: true, ...DEMO_WATCHERS });
      if (view === 'promotions') return json(ctx.connected ? { demo: false, promotions: await listPromotions(lib) } : { demo: true, promotions: [] });
      if (view === 'shipping') {
        if (!ctx.connected) return json({ demo: true, ...DEMO_SHIPPING });
        const [rules, groups] = await Promise.all([getShippingRules(lib), shippingGroups(lib)]);
        return json({ demo: false, rules, groups, max_per_call: MAX_APPLY });
      }
      if (view === 'results') {
        if (!ctx.connected) return json({ demo: true, ...DEMO_RESULTS });
        const days = new URL(req.url).searchParams.get('days') || 30;
        const [results, ebay] = await Promise.all([promotionResults({ ...lib, days }), ebayPromotionReport(lib).catch((e) => ({ promotions: [], note: e.message }))]);
        return json({ demo: false, ...results, ebay });
      }
      if (!ctx.connected) return json({ demo: true, sales: [] });
      const sync = await syncPromoted(lib).catch((e) => ({ synced: false, error: e.ebay?.message || e.message }));
      return json({ demo: false, sales: await listSales(lib), sync });
    }

    const itemIds = Array.isArray(body.itemIds) ? body.itemIds.map(String) : [];
    if (['promote', 'unpromote', 'start_sale'].includes(body.action)) {
      if (!itemIds.length) return json({ error: 'Choose at least one listing.' }, 400);
      if (itemIds.length > MAX_ITEMS) return json({ error: `Up to ${MAX_ITEMS} listings at a time.` }, 400);
    }
    if (body.action === 'create_promotion' && (body.preview || !ctx.connected)) {
      // Check everything and summarize; nothing goes to eBay.
      const r = ctx.connected ? await resolveTarget(ctx.admin, ctx.userId, body.spec?.target) : { target: body.spec?.target || {}, image: 'https://i.ebayimg.com/demo/s-l500.jpg', refused: [] };
      const built = buildPromotion({ ...body.spec, target: r.target }, { image: r.image });
      if (body.preview) return json({ preview: true, demo: !ctx.connected, summary: built.summary, refused: r.refused });
      return json({ demo: true, created: true, id: 'DEMO', summary: built.summary });
    }
    if (body.action === 'save_shipping_rule' && (body.preview || !ctx.connected)) {
      const built = buildRuleXml(body.rule || {});
      return json(body.preview ? { preview: true, demo: !ctx.connected, summary: built.summary } : { demo: true, saved: true, summary: built.summary, rules: DEMO_SHIPPING.rules });
    }
    if (body.action === 'apply_shipping_rules') {
      if (!itemIds.length) return json({ error: 'Choose at least one listing.' }, 400);
      if (!ctx.connected) return json({ demo: true, changed: Math.min(itemIds.length, MAX_APPLY), remaining: itemIds.slice(MAX_APPLY), results: itemIds.slice(0, MAX_APPLY).map((id) => ({ item_id: id, ok: true })) });
    }
    if (!ctx.connected) {
      if (body.action === 'change_promotion') return json({ demo: true, ok: true });
      // Check the numbers the same way, then pretend.
      if (body.action === 'promote') { const rate = adRate(body.rate); return json({ demo: true, changed: itemIds.length, rate, results: itemIds.map((id) => ({ item_id: id, ok: true, rate })) }); }
      if (body.action === 'unpromote') return json({ demo: true, changed: itemIds.length, results: itemIds.map((id) => ({ item_id: id, ok: true })) });
      if (body.action === 'start_sale') { const pct = salePct(body.pct); saleDays(body.days); return json({ demo: true, started: true, results: itemIds.map((id) => ({ item_id: id, ok: true, pct })) }); }
      if (body.action === 'end_sale') return json({ demo: true, ended: true });
      if (body.action === 'send_offers') {
        const offers = Array.isArray(body.offers) ? body.offers : [];
        if (!offers.length) return json({ error: 'Choose at least one listing.' }, 400);
        const results = offers.map((o) => { try { if (o.price == null) offerPct(o.pct); return { item_id: String(o.itemId), ok: true, buyers: 2 }; } catch (e) { return { item_id: String(o.itemId), ok: false, error: e.message }; } });
        return json({ demo: true, sent: results.filter((r) => r.ok).length, buyers: results.filter((r) => r.ok).length * 2, results });
      }
    }
    switch (body.action) {
      case 'promote': return json(await promoteListings(lib, { itemIds, rate: body.rate }));
      case 'unpromote': return json(await unpromoteListings(lib, { itemIds }));
      case 'start_sale': return json(await startSale(lib, { itemIds, pct: body.pct, days: body.days, name: body.name }));
      case 'end_sale': return json(await endSale(lib, { saleId: body.saleId }));
      case 'create_promotion': return json(await createPromotion(lib, body.spec || {}));
      case 'change_promotion': return json(await changePromotion(lib, { id: body.id, type: body.type, action: body.do }));
      case 'save_shipping_rule': return json(await saveShippingRule(lib, body.rule || {}));
      case 'apply_shipping_rules': return json(await applyShippingRules(lib, { itemIds, flatRuleId: body.flatRuleId, calcRuleId: body.calcRuleId, promo: body.promo }));
      case 'send_offers': return json(await sendWatcherOffers(lib, { offers: body.offers, message: body.message }));
      default: return json({ error: 'Unknown action. Use promote, unpromote, start_sale, end_sale, send_offers, create_promotion, change_promotion, save_shipping_rule or apply_shipping_rules.' }, 400);
    }
  } catch (err) {
    if (err.status && err.status < 500) return json({ error: err.message }, err.status);
    if (err.status === 502) return json({ error: err.message }, 502);
    console.error('ebay-promotions', err);
    return json({ error: 'Promotion failed', detail: err.message }, 500);
  }
};

// Sample data for demo mode (no eBay account connected).
const DEMO_WATCHERS = {
  count: 2,
  listings: [
    { item_id: 'DEMO-1002', title: 'Umbreon VMAX Alt Art 215/203 Evolving Skies PSA 10', price: 899, watchers: 21, buy_it_now: true, on_sale: null, last_offer: null },
    { item_id: 'DEMO-1001', title: 'Charizard VMAX 020/189 Darkness Ablaze Pokemon NM', price: 54.99, watchers: 6, buy_it_now: true, on_sale: null, last_offer: null },
  ],
};
const DEMO_RESULTS = {
  days: 30, sales: 9, revenue: 412.5, promoted_share: 61, orders_synced_at: null,
  offers_sent: { listings: 3, buyers: 7 },
  groups: [
    { key: 'promo:demo', label: '15% off sale', kind: 'discount', sales: 3, items: 3, revenue: 140, discount: 24.7, ad_fees: 0, avg_sale: 46.67, examples: [] },
    { key: 'watcher_offers', label: 'Offer to watchers', kind: 'offer', sales: 2, items: 2, revenue: 92, discount: 0, ad_fees: 0, avg_sale: 46, examples: [] },
    { key: 'ads', label: 'Promoted Listings', kind: 'ads', sales: 1, items: 1, revenue: 20, discount: 0, ad_fees: 1.2, avg_sale: 20, examples: [] },
    { key: 'none', label: 'No promotion', kind: 'none', sales: 3, items: 3, revenue: 160.5, discount: 0, ad_fees: 0, avg_sale: 53.5, examples: [] },
  ],
  ebay: { promotions: [] },
};

const DEMO_SHIPPING = {
  rules: {
    combine_days: 7,
    flat: [{ id: 'DEMO-F1', name: 'Extra cards ship free', group: 'flat', kind: 'each_extra_ships_for', amount: 0, summary: 'Each extra card ships free' }],
    calculated: [{ id: 'DEMO-C1', name: 'One package', group: 'calculated', kind: 'combine_weight', summary: 'Weighed as one package (buyer pays shipping once)' }],
    promo: null,
  },
  groups: [
    { key: 'policy:1', policy_id: '1', name: 'Envelope, 3 business days', shipping: 'calculated', count: 2, min_price: 0.99, max_price: 19.99, item_ids: ['DEMO-1001', 'DEMO-1003'], using: { unknown: 2 } },
    { key: 'policy:2', policy_id: '2', name: 'Parcel, 3 business days', shipping: 'calculated', count: 1, min_price: 899, max_price: 899, item_ids: ['DEMO-1002'], using: { unknown: 1 } },
  ],
  max_per_call: 25,
};
