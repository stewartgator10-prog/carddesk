// netlify/functions/ebay-quota.js
// GET /api/ebay-quota -> eBay's call limits for the app and for this seller, next to what a selling day
// needs (13 new listings by default; ?listings=N&prices=N&buy2=N change the day). Read-only.
import { getSellerContext } from '../lib/seller-adapter.js';
import { getAppToken } from '../lib/ebay-browse.js';
import { readRateLimits, dailyCallPlan, headroom } from '../lib/ebay-quota.js';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export default async (req) => {
  if (req.method !== 'GET') return json({ error: 'Use GET' }, 405);
  try {
    const ctx = await getSellerContext(req, { withToken: true });
    if (ctx.response) return ctx.response;
    const q = new URL(req.url).searchParams;
    const plan = dailyCallPlan({
      ...(q.has('listings') ? { newListings: q.get('listings') } : {}),
      ...(q.has('prices') ? { priceChanges: q.get('prices') } : {}),
      ...(q.has('buy2') ? { buy2Listings: q.get('buy2') } : {}),
    });
    let appToken = null;
    try { appToken = await getAppToken(); } catch (e) { console.error('ebay quota app token', e.message); }
    const limits = await readRateLimits({ appToken, userToken: ctx.connected ? ctx.token : null });
    return json({ plan, headroom: headroom(limits, plan), limits, connected: !!ctx.connected });
  } catch (err) {
    return json({ error: `Couldn't read eBay's limits: ${err.message}` }, 502);
  }
};

export const config = { path: '/api/ebay-quota' };
