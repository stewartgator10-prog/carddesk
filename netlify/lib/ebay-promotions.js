// netlify/lib/ebay-promotions.js
// Promotions on live eBay listings, chosen by the seller (the Repricer) or an AI agent (the connector):
//   - Promoted Listings Standard: the listing's ad in the seller's CardDesk campaign, at an ad rate of
//     2.0 to 100% (one decimal), paid only when it sells. Turn on, change the rate, turn off.
//   - Sales (markdowns): N% off (5 to 80, whole numbers) for 1 to 45 days, shown on eBay with the
//     old price crossed out. eBay only allows these for sellers with an eBay Store.
// Everything goes through eBay's Marketing API with the seller's own token (sell.marketing scope).
// Functions never throw for an eBay refusal of one listing: each listing gets its own result.
import { ebayError, needsReconnect, createCampaign, RECONNECT_FOR_PROMO } from './ebay-promote.js';

const MARKETING = 'https://api.ebay.com/sell/marketing/v1';
export const MAX_PER_CALL = 500;            // eBay's limit for the bulk ad calls
export const MAX_SALE_ITEMS = 500;          // eBay allows 2000; one sale from CardDesk is kept to 500
export const RECONNECT = RECONNECT_FOR_PROMO.replace(', then publish again.', ', then try again.');
export const STORE_NEEDED = 'eBay only lets sellers with an eBay Store run sales (markdowns). Promoted Listings work without one.';

async function must(p) { const { data, error } = await p; if (error) throw new Error(error.message); return data; }
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const chunks = (a, n) => { const out = []; for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n)); return out; };
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const headers = (token) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' });
const pathId = (id) => (String(id).includes('@') ? String(id) : `${id}@EBAY_US`);
const errText = (errs = []) => errs.map((e) => e.longMessage || e.message).filter(Boolean).join('; ').slice(0, 200);

// "5" -> 5; "4.25" -> 4.3. eBay takes 2.0 to 100.0 with one decimal.
export function adRate(v) {
  const n = Math.round(Number(v) * 10) / 10;
  if (!Number.isFinite(n) || n < 2 || n > 100) throw fail('The ad rate must be between 2% and 100%.');
  return n;
}
export function salePct(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 5 || n > 80) throw fail('The sale must be a whole percent from 5% to 80% off.');
  return n;
}
export function saleDays(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 45) throw fail('A sale runs from 1 to 45 days.');
  return n;
}

// The seller's active listings among itemIds, and a result for each one that isn't.
async function ownActive(db, userId, itemIds, { buyItNowOnly = false } = {}) {
  const ids = [...new Set((itemIds || []).map(String).filter(Boolean))];
  if (!ids.length) throw fail('Choose at least one listing.');
  const rows = [];
  for (const part of chunks(ids, 300)) {
    rows.push(...await must(db.from('ebay_listings').select('item_id, title, price, status, listing_type, image_url, promo_rate, sale_id, sale_pct, sale_ends_at')
      .eq('user_id', userId).in('item_id', part)));
  }
  const byId = new Map(rows.map((r) => [String(r.item_id), r]));
  const ok = [], refused = [];
  for (const id of ids) {
    const l = byId.get(id);
    if (!l || l.status !== 'Active') refused.push({ item_id: id, ok: false, error: 'not one of your live eBay listings' });
    else if (buyItNowOnly && l.listing_type && l.listing_type !== 'FixedPriceItem') refused.push({ item_id: id, ok: false, error: 'auction: sales are for Buy It Now listings' });
    else ok.push(l);
  }
  return { listings: ok, refused };
}

async function campaignFor(db, userId, token, rate, fetchImpl, { create = true } = {}) {
  const acct = await must(db.from('ebay_accounts').select('promo_campaign_id').eq('user_id', userId).maybeSingle());
  if (acct?.promo_campaign_id || !create) return acct?.promo_campaign_id || null;
  const id = await createCampaign({ token, pct: rate, fetchImpl });
  await must(db.from('ebay_accounts').update({ promo_campaign_id: id }).eq('user_id', userId));
  return id;
}

async function bulk(fetchImpl, token, campaignId, op, requests) {
  const res = await fetchImpl(`${MARKETING}/ad_campaign/${encodeURIComponent(campaignId)}/${op}`, { method: 'POST', headers: headers(token), body: JSON.stringify({ requests }) });
  if (res.status === 200 || res.status === 207) return (await res.json().catch(() => ({}))).responses || [];
  throw Object.assign(new Error(op), { ebay: await ebayError(res) });
}
const okStatus = (r) => r.statusCode >= 200 && r.statusCode < 300;
const alreadyAd = (r) => (r.errors || []).some((e) => Number(e.errorId) === 35036 || /already exists/i.test(e.message || ''));
const noAd = (r) => r.statusCode === 404 || (r.errors || []).some((e) => /not found|does not exist|no ad/i.test(`${e.message} ${e.longMessage}`));

function friendly(e) {
  const eb = e.ebay;
  if (eb && needsReconnect(eb)) return RECONNECT;
  if (eb && /38204|ebay store|not eligible for promotions/i.test(eb.message)) return STORE_NEEDED;
  if (eb && eb.status >= 500) return 'eBay had a problem and may or may not have made the change. Reload in a minute to see where things stand.';
  return eb ? `eBay refused: ${eb.message}` : e.message;
}

// Turns Promoted Listings on (or changes the rate) for these listings at `rate` %.
export async function promoteListings({ db, userId, token, fetchImpl = fetch }, { itemIds, rate }) {
  const pct = adRate(rate);
  const { listings, refused } = await ownActive(db, userId, itemIds);
  const results = [...refused];
  if (!listings.length) return { changed: 0, rate: pct, results };
  try {
    let campaignId = await campaignFor(db, userId, token, pct, fetchImpl);
    for (const part of chunks(listings.map((l) => String(l.item_id)), MAX_PER_CALL)) {
      let resp;
      try { resp = await bulk(fetchImpl, token, campaignId, 'bulk_create_ads_by_listing_id', part.map((id) => ({ listingId: id, bidPercentage: pct.toFixed(1) }))); }
      catch (e) {
        // The stored campaign was deleted or has ended: start a new one once.
        if (e.ebay?.status !== 404 && !/campaign/i.test(e.ebay?.message || '')) throw e;
        await must(db.from('ebay_accounts').update({ promo_campaign_id: null }).eq('user_id', userId));
        campaignId = await campaignFor(db, userId, token, pct, fetchImpl);
        resp = await bulk(fetchImpl, token, campaignId, 'bulk_create_ads_by_listing_id', part.map((id) => ({ listingId: id, bidPercentage: pct.toFixed(1) })));
      }
      const byId = new Map(resp.map((r) => [String(r.listingId), r]));
      const update = [];
      for (const id of part) {
        const r = byId.get(id);
        if (r && okStatus(r)) results.push({ item_id: id, ok: true, rate: pct });
        else if (r && alreadyAd(r)) update.push(id);
        else results.push({ item_id: id, ok: false, error: r ? errText(r.errors) || `eBay status ${r.statusCode}` : 'eBay gave no answer for this listing' });
      }
      if (update.length) {
        const up = await bulk(fetchImpl, token, campaignId, 'bulk_update_ads_bid_by_listing_id', update.map((id) => ({ listingId: id, bidPercentage: pct.toFixed(1) })));
        const upById = new Map(up.map((r) => [String(r.listingId), r]));
        for (const id of update) {
          const r = upById.get(id);
          results.push(r && okStatus(r) ? { item_id: id, ok: true, rate: pct }
            : { item_id: id, ok: false, error: 'already promoted in another campaign (set up in eBay Seller Hub); change it there' });
        }
      }
    }
  } catch (e) {
    const message = friendly(e);
    for (const l of listings) if (!results.some((r) => r.item_id === String(l.item_id))) results.push({ item_id: String(l.item_id), ok: false, error: message });
  }
  const done = results.filter((r) => r.ok).map((r) => r.item_id);
  for (const part of chunks(done, 300)) await must(db.from('ebay_listings').update({ promo_rate: pct, promo_at: new Date().toISOString() }).eq('user_id', userId).in('item_id', part));
  return { changed: done.length, rate: pct, results };
}

// Turns Promoted Listings off for these listings (removes their ads from the CardDesk campaign).
export async function unpromoteListings({ db, userId, token, fetchImpl = fetch }, { itemIds }) {
  const { listings, refused } = await ownActive(db, userId, itemIds);
  const results = [...refused];
  const campaignId = await campaignFor(db, userId, token, 2, fetchImpl, { create: false });
  const ids = listings.map((l) => String(l.item_id));
  if (!campaignId) {
    for (const id of ids) results.push({ item_id: id, ok: true, note: 'was not promoted by CardDesk' });
  } else {
    try {
      for (const part of chunks(ids, MAX_PER_CALL)) {
        const resp = await bulk(fetchImpl, token, campaignId, 'bulk_delete_ads_by_listing_id', part.map((id) => ({ listingId: id })));
        const byId = new Map(resp.map((r) => [String(r.listingId), r]));
        for (const id of part) {
          const r = byId.get(id);
          if (r && (okStatus(r) || noAd(r))) results.push({ item_id: id, ok: true });
          else results.push({ item_id: id, ok: false, error: r ? errText(r.errors) || `eBay status ${r.statusCode}` : 'eBay gave no answer for this listing' });
        }
      }
    } catch (e) {
      const message = e.ebay?.status === 404 ? null : friendly(e);
      for (const id of ids) if (!results.some((r) => r.item_id === id)) results.push(message ? { item_id: id, ok: false, error: message } : { item_id: id, ok: true, note: 'the CardDesk campaign has ended' });
    }
  }
  const done = results.filter((r) => r.ok && ids.includes(r.item_id)).map((r) => r.item_id);
  for (const part of chunks(done, 300)) await must(db.from('ebay_listings').update({ promo_rate: null, promo_at: new Date().toISOString() }).eq('user_id', userId).in('item_id', part));
  return { changed: done.length, results };
}

// Reads which listings have an ad in the CardDesk campaign, and their rates, from eBay.
export async function syncPromoted({ db, userId, token, fetchImpl = fetch }) {
  const campaignId = await campaignFor(db, userId, token, 2, fetchImpl, { create: false });
  if (!campaignId) return { synced: false };
  const rates = new Map();
  let url = `${MARKETING}/ad_campaign/${encodeURIComponent(campaignId)}/ad?limit=500`;
  for (let page = 0; url && page < 40; page++) {
    const res = await fetchImpl(url, { headers: headers(token) });
    if (!res.ok) throw Object.assign(new Error('ads'), { ebay: await ebayError(res) });
    const j = await res.json();
    for (const a of j.ads || []) if (a.listingId) rates.set(String(a.listingId), Number(a.bidPercentage));
    url = j.next || null;
  }
  const rows = await must(db.from('ebay_listings').select('item_id, promo_rate').eq('user_id', userId).eq('status', 'Active'));
  let changed = 0;
  for (const r of rows) {
    const want = rates.has(String(r.item_id)) ? rates.get(String(r.item_id)) : null;
    if ((r.promo_rate == null ? null : Number(r.promo_rate)) !== want) {
      await must(db.from('ebay_listings').update({ promo_rate: want }).eq('user_id', userId).eq('item_id', r.item_id));
      changed++;
    }
  }
  return { synced: true, promoted: rates.size, changed };
}

// ---------- sales (markdowns) ----------
const bigPhoto = (url) => (url ? String(url).replace(/\/s-l\d+\./, '/s-l1600.').replace(/^http:/, 'https:') : null);
export const saleStatus = (s, now = Date.now()) => (Date.parse(s.ends_at) <= now ? 'ended' : Date.parse(s.starts_at) > now ? 'scheduled' : 'running');

// Puts these Buy It Now listings on sale: pct % off for `days` days, starting in a couple of minutes.
export async function startSale({ db, userId, token, fetchImpl = fetch, now = Date.now() }, { itemIds, pct, days, name }) {
  const off = salePct(pct), len = saleDays(days);
  const { listings, refused } = await ownActive(db, userId, itemIds, { buyItNowOnly: true });
  const results = [...refused];
  const inSale = listings.filter((l) => l.sale_id && l.sale_ends_at && Date.parse(l.sale_ends_at) > now);
  for (const l of inSale) results.push({ item_id: String(l.item_id), ok: false, error: `already in a ${l.sale_pct}% sale until ${l.sale_ends_at.slice(0, 10)}; end that sale first` });
  const go = listings.filter((l) => !inSale.includes(l));
  if (go.length > MAX_SALE_ITEMS) throw fail(`A sale can hold up to ${MAX_SALE_ITEMS} listings from here. Choose fewer.`);
  if (!go.length) return { started: false, results };
  const image = bigPhoto(go.find((l) => l.image_url)?.image_url);
  if (!image) throw fail('eBay needs a photo for the sale, and none of these listings has one synced yet. Sync your listings and try again.');
  const start = now + 2 * 60_000, end = start + len * 86_400_000;
  const label = String(name || '').replace(/[<>]/g, '').trim().slice(0, 60);
  const body = {
    name: `${label || `CardDesk ${off}% off`} ${iso(start).slice(0, 10)}`.slice(0, 90),
    description: `${off}% off select cards`.slice(0, 50),
    marketplaceId: 'EBAY_US',
    startDate: iso(start), endDate: iso(end),
    promotionStatus: 'SCHEDULED',
    promotionImageUrl: image,
    applyFreeShipping: false, autoSelectFutureInventory: false, blockPriceIncreaseInItemRevision: false,
    selectedInventoryDiscounts: [{
      discountBenefit: { percentageOffItem: String(off) },
      inventoryCriterion: { inventoryCriterionType: 'INVENTORY_BY_VALUE', listingIds: go.map((l) => String(l.item_id)) },
    }],
  };
  let id;
  try {
    const res = await fetchImpl(`${MARKETING}/item_price_markdown`, { method: 'POST', headers: headers(token), body: JSON.stringify(body) });
    if (res.status !== 201 && !res.ok) throw Object.assign(new Error('sale'), { ebay: await ebayError(res) });
    id = (res.headers.get('location') || '').split('/').pop().replace(/@.*$/, '');
    if (!id) throw Object.assign(new Error('sale'), { ebay: { status: res.status, message: 'eBay did not return the new sale' } });
  } catch (e) {
    const message = friendly(e);
    for (const l of go) results.push({ item_id: String(l.item_id), ok: false, error: message });
    return { started: false, error: message, results };
  }
  const ids = go.map((l) => String(l.item_id));
  await must(db.from('ebay_sales').insert({ user_id: userId, promotion_id: id, name: body.name, pct: off, item_ids: ids, starts_at: body.startDate, ends_at: body.endDate, body }));
  for (const part of chunks(ids, 300)) await must(db.from('ebay_listings').update({ sale_id: id, sale_pct: off, sale_ends_at: body.endDate }).eq('user_id', userId).in('item_id', part));
  for (const id_ of ids) results.push({ item_id: id_, ok: true, pct: off });
  return { started: true, sale: { id, pct: off, starts_at: body.startDate, ends_at: body.endDate, listings: ids.length }, results };
}

// Ends a sale early. A scheduled sale is deleted; a running one gets an earlier end (eBay keeps a
// sale for at least 24 hours from its start, so a brand-new sale ends at that point).
export async function endSale({ db, userId, token, fetchImpl = fetch, now = Date.now() }, { saleId }) {
  const s = await must(db.from('ebay_sales').select('*').eq('user_id', userId).eq('promotion_id', String(saleId || '')).maybeSingle());
  if (!s) throw fail('That sale isn\'t one CardDesk started. Sales made in eBay Seller Hub are ended there.', 404);
  const status = saleStatus(s, now);
  if (status === 'ended') return { ended: true, ends_at: s.ends_at, note: 'already over' };
  try {
    if (status === 'scheduled') {
      const res = await fetchImpl(`${MARKETING}/item_price_markdown/${encodeURIComponent(pathId(s.promotion_id))}`, { method: 'DELETE', headers: headers(token) });
      if (!res.ok && res.status !== 404) throw Object.assign(new Error('sale'), { ebay: await ebayError(res) });
      const at = new Date(now).toISOString();
      await must(db.from('ebay_sales').update({ ends_at: at, ended_early_at: at }).eq('user_id', userId).eq('promotion_id', s.promotion_id));
      await must(db.from('ebay_listings').update({ sale_id: null, sale_pct: null, sale_ends_at: null }).eq('user_id', userId).eq('sale_id', s.promotion_id));
      return { ended: true, ends_at: at };
    }
    const end = Math.max(now + 5 * 60_000, Date.parse(s.starts_at) + 24 * 3600_000 + 60_000);
    if (end >= Date.parse(s.ends_at)) return { ended: false, ends_at: s.ends_at, note: 'eBay keeps a sale for at least 24 hours; it already ends then' };
    const body = { ...(s.body || {}), endDate: iso(end), promotionStatus: 'SCHEDULED' };
    const res = await fetchImpl(`${MARKETING}/item_price_markdown/${encodeURIComponent(pathId(s.promotion_id))}`, { method: 'PUT', headers: headers(token), body: JSON.stringify(body) });
    if (!res.ok) throw Object.assign(new Error('sale'), { ebay: await ebayError(res) });
    await must(db.from('ebay_sales').update({ ends_at: body.endDate, ended_early_at: new Date(now).toISOString(), body }).eq('user_id', userId).eq('promotion_id', s.promotion_id));
    await must(db.from('ebay_listings').update({ sale_ends_at: body.endDate }).eq('user_id', userId).eq('sale_id', s.promotion_id));
    return { ended: true, ends_at: body.endDate, note: end > now + 6 * 60_000 ? 'eBay keeps a sale for at least 24 hours from its start, so it ends then' : undefined };
  } catch (e) {
    throw fail(friendly(e), 502);
  }
}

export async function listSales({ db, userId, now = Date.now() }) {
  const rows = await must(db.from('ebay_sales').select('promotion_id, name, pct, item_ids, starts_at, ends_at, ended_early_at, created_at').eq('user_id', userId));
  return rows
    .map((s) => ({ id: s.promotion_id, name: s.name, pct: s.pct, listings: (s.item_ids || []).length, item_ids: s.item_ids || [], starts_at: s.starts_at, ends_at: s.ends_at, status: saleStatus(s, now) }))
    .filter((s) => s.status !== 'ended' || Date.parse(s.ends_at) > now - 7 * 86_400_000)
    .sort((a, b) => String(b.starts_at).localeCompare(String(a.starts_at)));
}
