// eBay API call limits: what the app is allowed per day, what's used, and what a selling day needs.
// eBay's Developer Analytics API reports the limits: rate_limit (the whole app, with an app token) and
// user_rate_limit (calls made for this seller, with the seller's token). Read-only; it changes nothing.
// Error 518 ("call usage limit has been reached") comes from the Trading API, whose limit is counted
// per call name (VerifyAddFixedPriceItem for the check, AddFixedPriceItem for publishing, and so on).
const ANALYTICS = 'https://api.ebay.com/developer/analytics/v1_beta';

// The eBay calls CardDesk makes, and what for.
export const CALL_USE = {
  VerifyAddFixedPriceItem: 'Check a card with eBay before publishing',
  AddFixedPriceItem: 'Publish a card',
  GetMyeBaySelling: 'Sync listings (200 per call)',
  GetItem: 'Read a listing back (combined shipping, Best Offer, shipping tier, listing setup)',
  ReviseFixedPriceItem: 'Change a live listing (combined shipping, Best Offer, photos, shipping tier)',
  ReviseInventoryStatus: 'Change prices (4 listings per call) and quantity',
  GetShippingDiscountProfiles: 'Read combined-shipping rules',
  SetShippingDiscountProfiles: 'Save combined-shipping rules',
  EndFixedPriceItem: 'End a listing',
  UploadSiteHostedPictures: 'Photo upload fallback (the Media API is tried first)',
};

export function flattenLimits(json, scope) {
  const rows = [];
  for (const api of json?.rateLimits || []) {
    for (const res of api.resources || []) {
      for (const rate of res.rates || []) {
        rows.push({
          scope, api_context: api.apiContext || null, api_name: api.apiName || null, api_version: api.apiVersion || null,
          resource: res.name || null, limit: rate.limit ?? null, remaining: rate.remaining ?? null, used: rate.count ?? null,
          window_seconds: rate.timeWindow ?? null, resets_at: rate.reset || null,
        });
      }
    }
  }
  return rows;
}

async function read(url, token, fetchImpl) {
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  const body = await res.text();
  if (!res.ok) throw Object.assign(new Error(`eBay limits ${res.status}: ${body.replace(/\s+/g, ' ').slice(0, 200)}`), { status: res.status });
  return JSON.parse(body || '{}');
}

// Both views; one failing doesn't hide the other.
export async function readRateLimits({ appToken, userToken, fetchImpl = fetch } = {}) {
  const out = { app: [], user: [], errors: [] };
  if (appToken) {
    try { out.app = flattenLimits(await read(`${ANALYTICS}/rate_limit/`, appToken, fetchImpl), 'app'); } catch (e) { out.errors.push(`app: ${e.message}`); }
  }
  if (userToken) {
    try { out.user = flattenLimits(await read(`${ANALYTICS}/user_rate_limit/`, userToken, fetchImpl), 'user'); } catch (e) { out.errors.push(`seller: ${e.message}`); }
  }
  return out;
}

// eBay calls for one selling day, from how CardDesk makes them (see CALL_USE).
// day: { newListings, checksPerListing, listingSyncs, activeListings, buy2Listings, buy2Rechecks,
//        priceChanges, bestOfferRetries, tierMoves }
export function dailyCallPlan(day = {}) {
  const n = (k, d) => { const v = Number(day[k]); return Number.isFinite(v) && v >= 0 ? v : d; };
  const listings = n('newListings', 13);
  const checks = Math.ceil(listings * n('checksPerListing', 1.5));      // a failed check is run again after a fix
  const syncPages = n('listingSyncs', 6) * Math.max(1, Math.ceil(n('activeListings', 550) / 200));
  const buy2 = n('buy2Listings', listings);
  const buy2Requests = Math.max(1, Math.ceil(buy2 / 25));
  const prices = n('priceChanges', 30);
  const bo = n('bestOfferRetries', 3);
  const tier = n('tierMoves', 3);
  const calls = {
    VerifyAddFixedPriceItem: checks,
    AddFixedPriceItem: listings,
    GetMyeBaySelling: syncPages,
    GetItem: buy2 * 2 + n('buy2Rechecks', Math.ceil(buy2 / 4)) + bo + tier,
    ReviseFixedPriceItem: buy2 + bo + tier,
    ReviseInventoryStatus: Math.ceil(prices / 4),
    GetShippingDiscountProfiles: buy2Requests,
  };
  return { calls, total: Object.values(calls).reduce((a, b) => a + b, 0) };
}

// Limits next to a day's needs, for the call names CardDesk uses (Trading API).
export function headroom(limits, plan) {
  const rows = [...(limits.app || []), ...(limits.user || [])].filter((r) => /trad/i.test(`${r.api_context} ${r.api_name}`));
  return Object.entries(plan.calls).map(([call, need]) => {
    const mine = rows.filter((r) => r.resource === call || (r.resource || '').toLowerCase() === call.toLowerCase());
    const pick = (scope) => mine.find((r) => r.scope === scope) || null;
    const app = pick('app'); const user = pick('user');
    const limit = app?.limit ?? user?.limit ?? null;
    return { call, use: CALL_USE[call] || '', need_per_day: need, limit, used_now: app?.used ?? user?.used ?? null,
      remaining_now: app?.remaining ?? user?.remaining ?? null, resets_at: app?.resets_at ?? user?.resets_at ?? null,
      enough: limit == null ? null : limit >= need * 2 };
  });
}
