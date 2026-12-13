// netlify/functions/ebay-promotions.js
// Promotions on live eBay listings (Repricer screen; the AI connector uses the same library).
//   GET  /api/ebay-promotions                 -> { sales, demo } and refreshes which listings are promoted
//   POST { action: 'promote',   itemIds, rate }        Promoted Listings on (or new ad rate), 2-100%
//   POST { action: 'unpromote', itemIds }              Promoted Listings off
//   POST { action: 'start_sale', itemIds, pct, days, name? }  N% off for 1-45 days (needs an eBay Store)
//   POST { action: 'end_sale',  saleId }
// The screen asks the seller before calling any POST; demo mode (no eBay account) never contacts eBay.
import { getSellerContext } from '../lib/seller-adapter.js';
import { requireFeature } from '../lib/billing.js';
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
      if (!ctx.connected) return json({ demo: true, sales: [] });
      const sync = await syncPromoted(lib).catch((e) => ({ synced: false, error: e.ebay?.message || e.message }));
      return json({ demo: false, sales: await listSales(lib), sync });
    }

    const itemIds = Array.isArray(body.itemIds) ? body.itemIds.map(String) : [];
    if (['promote', 'unpromote', 'start_sale'].includes(body.action)) {
      if (!itemIds.length) return json({ error: 'Choose at least one listing.' }, 400);
      if (itemIds.length > MAX_ITEMS) return json({ error: `Up to ${MAX_ITEMS} listings at a time.` }, 400);
    }
    if (!ctx.connected) {
      // Check the numbers the same way, then pretend.
      if (body.action === 'promote') { const rate = adRate(body.rate); return json({ demo: true, changed: itemIds.length, rate, results: itemIds.map((id) => ({ item_id: id, ok: true, rate })) }); }
      if (body.action === 'unpromote') return json({ demo: true, changed: itemIds.length, results: itemIds.map((id) => ({ item_id: id, ok: true })) });
      if (body.action === 'start_sale') { const pct = salePct(body.pct); saleDays(body.days); return json({ demo: true, started: true, results: itemIds.map((id) => ({ item_id: id, ok: true, pct })) }); }
      if (body.action === 'end_sale') return json({ demo: true, ended: true });
    }
    switch (body.action) {
      case 'promote': return json(await promoteListings(lib, { itemIds, rate: body.rate }));
      case 'unpromote': return json(await unpromoteListings(lib, { itemIds }));
      case 'start_sale': return json(await startSale(lib, { itemIds, pct: body.pct, days: body.days, name: body.name }));
      case 'end_sale': return json(await endSale(lib, { saleId: body.saleId }));
      default: return json({ error: 'Unknown action. Use promote, unpromote, start_sale or end_sale.' }, 400);
    }
  } catch (err) {
    if (err.status && err.status < 500) return json({ error: err.message }, err.status);
    if (err.status === 502) return json({ error: err.message }, 502);
    console.error('ebay-promotions', err);
    return json({ error: 'Promotion failed', detail: err.message }, 500);
  }
};
