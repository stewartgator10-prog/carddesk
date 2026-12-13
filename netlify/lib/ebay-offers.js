// netlify/lib/ebay-offers.js
// Offers to interested buyers, and which sales came from which promotion.
//
// Offers (eBay Sell Negotiation API, sell.inventory scope):
//   - findWatched: the seller's live listings that have interested buyers (watchers or cart adds).
//   - sendWatcherOffers: sends every interested buyer of each listing an offer at N% off (min 5) or a
//     set price. eBay takes one listing per call, the offer lasts 2 days, and counter-offers are off.
//     eBay never says who the buyers are beyond a masked name, and the listing's own price is unchanged.
//
// Results (promotionResults): built from the orders CardDesk already syncs (Profit), so no extra eBay
// report is needed. Each sold line is put in one group, first match wins:
//   a discount / coupon / sale eBay applied to it (the order's appliedPromotions) -> that promotion
//   an offer CardDesk sent on that listing, sold while the offer was open           -> "Offer to watchers"
//   an ad fee charged for it (Promoted Listings)                                     -> "Promoted Listings"
//   otherwise                                                                        -> "No promotion"
// A sale can carry an ad fee and a discount at once; the ad fee is still added to that group's ad cost.
// eBay's own per-promotion numbers (sales lift etc.) come from promotion_report when the seller has any.
import { ebayError, needsReconnect } from './ebay-promote.js';

const NEGOTIATION = 'https://api.ebay.com/sell/negotiation/v1';
const MARKETING = 'https://api.ebay.com/sell/marketing/v1';
export const OFFER_HOURS = 48;            // eBay fixes offers to interested buyers at 2 days
export const MAX_OFFERS_PER_CALL = 25;    // one eBay call per listing
export const RECONNECT = 'Offers need eBay\'s listing permission again: reconnect eBay in Listings & Prices → eBay account, then try again.';

async function must(p) { const { data, error } = await p; if (error) throw new Error(error.message); return data; }
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const headers = (token) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json', 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US' });
const round2 = (n) => Math.round(n * 100) / 100;
const num = (a) => (a == null ? 0 : Number(typeof a === 'object' ? a.value : a) || 0);

// Listing ids with interested buyers, straight from eBay.
async function eligibleIds(token, fetchImpl) {
  const ids = [];
  let url = `${NEGOTIATION}/find_eligible_items?limit=200`;
  for (let page = 0; url && page < 50; page++) {
    const res = await fetchImpl(url, { headers: headers(token) });
    if (res.status === 204) break;
    if (!res.ok) throw Object.assign(new Error('eligible'), { ebay: await ebayError(res) });
    const j = await res.json().catch(() => ({}));
    for (const e of j.eligibleItems || []) if (e.listingId) ids.push(String(e.listingId));
    url = j.next || null;
  }
  return ids;
}

export async function findWatched({ db, userId, token, fetchImpl = fetch, now = Date.now() }) {
  let ids;
  try { ids = await eligibleIds(token, fetchImpl); }
  catch (e) { if (e.ebay && needsReconnect(e.ebay)) throw fail(RECONNECT, 409); throw fail(e.ebay ? `eBay refused: ${e.ebay.message}` : e.message, 502); }
  if (!ids.length) return { count: 0, listings: [] };
  const rows = [];
  for (let i = 0; i < ids.length; i += 300) {
    rows.push(...await must(db.from('ebay_listings').select('item_id, title, price, watch_count, listing_type, image_url, view_url, best_offer, sale_pct, sale_ends_at, status')
      .eq('user_id', userId).in('item_id', ids.slice(i, i + 300))));
  }
  const byId = new Map(rows.map((r) => [String(r.item_id), r]));
  const sent = await must(db.from('ebay_watcher_offers').select('item_id, discount_pct, offer_price, buyers, sent_at, expires_at').eq('user_id', userId).in('item_id', ids.slice(0, 1000)));
  const last = new Map();
  for (const s of sent) { const k = String(s.item_id); if (!last.has(k) || s.sent_at > last.get(k).sent_at) last.set(k, s); }
  const listings = ids.map((id) => {
    const l = byId.get(id) || {};
    const o = last.get(id);
    return {
      item_id: id, title: l.title || null, price: l.price != null ? Number(l.price) : null, watchers: l.watch_count ?? null,
      buy_it_now: !l.listing_type || l.listing_type === 'FixedPriceItem', image: l.image_url || null, url: l.view_url || null,
      on_sale: l.sale_ends_at && Date.parse(l.sale_ends_at) > now ? l.sale_pct : null,
      last_offer: o ? { pct: o.discount_pct != null ? Number(o.discount_pct) : null, price: o.offer_price != null ? Number(o.offer_price) : null, buyers: o.buyers, sent_at: o.sent_at, open: Date.parse(o.expires_at) > now } : null,
    };
  }).sort((a, b) => (b.watchers || 0) - (a.watchers || 0));
  return { count: listings.length, listings };
}

export function offerPct(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 5 || n > 80) throw fail('The offer must be a whole percent from 5% to 80% off.');
  return n;
}

// Sends offers on each listing. offers: [{ itemId, pct? , price? }] (pct or price per listing).
export async function sendWatcherOffers({ db, userId, token, fetchImpl = fetch, now = Date.now() }, { offers, message = '' }) {
  if (!Array.isArray(offers) || !offers.length) throw fail('Choose at least one listing.');
  if (offers.length > MAX_OFFERS_PER_CALL) throw fail(`Up to ${MAX_OFFERS_PER_CALL} listings at a time.`);
  const text = String(message || '').trim().slice(0, 2000);
  const ids = [...new Set(offers.map((o) => String(o.itemId)))];
  const rows = await must(db.from('ebay_listings').select('item_id, title, price, status, listing_type').eq('user_id', userId).in('item_id', ids));
  const byId = new Map(rows.map((r) => [String(r.item_id), r]));
  const results = [];
  for (const o of offers) {
    const id = String(o.itemId);
    const l = byId.get(id);
    if (!l || l.status !== 'Active') { results.push({ item_id: id, ok: false, error: 'not one of your live eBay listings' }); continue; }
    const listPrice = Number(l.price);
    let pct = null, price = null;
    try {
      if (o.price != null && o.price !== '') {
        price = round2(Number(o.price));
        if (!(price >= 0.99) || !(price < listPrice)) throw fail(`The offer price must be under the listing price (${listPrice.toFixed(2)}).`);
        if (price > round2(listPrice * 0.95)) throw fail('eBay needs an offer of at least 5% off.');
      } else pct = offerPct(o.pct);
    } catch (e) { results.push({ item_id: id, ok: false, error: e.message }); continue; }
    const item = { listingId: id, quantity: 1, ...(price != null ? { price: { value: price.toFixed(2), currency: 'USD' } } : { discountPercentage: String(pct) }) };
    const body = { allowCounterOffer: false, offerDuration: { unit: 'DAY', value: 2 }, offeredItems: [item], ...(text ? { message: text } : {}) };
    try {
      const res = await fetchImpl(`${NEGOTIATION}/send_offer_to_interested_buyers`, { method: 'POST', headers: headers(token), body: JSON.stringify(body) });
      if (!res.ok) throw Object.assign(new Error('offer'), { ebay: await ebayError(res) });
      const j = await res.json().catch(() => ({}));
      const sent = (j.offers || []).filter((x) => x.offerId);
      const offerPrice = price ?? round2(listPrice * (1 - pct / 100));
      await must(db.from('ebay_watcher_offers').insert({
        user_id: userId, item_id: id, title: l.title, list_price: listPrice, offer_price: offerPrice,
        discount_pct: pct ?? round2((1 - price / listPrice) * 100), buyers: sent.length || 0, offer_ids: sent.map((x) => String(x.offerId)),
        message: text || null, sent_at: new Date(now).toISOString(), expires_at: new Date(now + OFFER_HOURS * 3600_000).toISOString(),
      }));
      results.push({ item_id: id, ok: true, buyers: sent.length, offer_price: offerPrice });
    } catch (e) {
      const eb = e.ebay;
      results.push({ item_id: id, ok: false, error: eb ? (needsReconnect(eb) ? RECONNECT : /no .*interested|not eligible|eligible/i.test(eb.message) ? 'no interested buyers can get an offer on this listing right now' : `eBay refused: ${eb.message}`) : e.message });
    }
  }
  return { sent: results.filter((r) => r.ok).length, buyers: results.reduce((a, r) => a + (r.buyers || 0), 0), results };
}

// ---------- results ----------
const NONE = 'none', ADS = 'ads', OFFERS = 'watcher_offers';

export async function promotionResults({ db, userId, days = 30, now = Date.now() }) {
  const d = Math.min(Math.max(Math.round(Number(days)) || 30, 1), 365);
  const since = new Date(now - d * 86400_000).toISOString();
  const lines = await must(db.from('ebay_order_lines').select('line_item_id, order_id, legacy_item_id, title, quantity, item_price, ad_fees, sold_at')
    .eq('user_id', userId).gte('sold_at', since));
  const orderIds = [...new Set(lines.map((l) => l.order_id))];
  const orders = [];
  for (let i = 0; i < orderIds.length; i += 200) {
    orders.push(...await must(db.from('ebay_orders').select('order_id, cancel_state, raw, updated_at').eq('user_id', userId).in('order_id', orderIds.slice(i, i + 200))));
  }
  const orderBy = new Map(orders.map((o) => [o.order_id, o]));
  const offers = await must(db.from('ebay_watcher_offers').select('item_id, sent_at, expires_at, discount_pct, buyers').eq('user_id', userId).gte('expires_at', since));
  const offersSent = await must(db.from('ebay_watcher_offers').select('buyers').eq('user_id', userId).gte('sent_at', since));
  const sales = await must(db.from('ebay_sales').select('promotion_id, name, pct').eq('user_id', userId));
  const saleName = new Map(sales.map((s) => [String(s.promotion_id), `${s.pct}% off sale`]));

  const groups = new Map();
  const group = (key, label, kind) => {
    if (!groups.has(key)) groups.set(key, { key, label, kind, sales: 0, items: 0, revenue: 0, discount: 0, ad_fees: 0, examples: [] });
    return groups.get(key);
  };
  for (const l of lines) {
    const o = orderBy.get(l.order_id);
    if (o?.cancel_state === 'CANCELED') continue;
    const raw = (o?.raw?.lineItems || []).find((x) => String(x.lineItemId) === String(l.line_item_id)) || {};
    const promos = (raw.appliedPromotions || []).filter((p) => p.promotionId || p.description);
    const soldAt = Date.parse(l.sold_at);
    const offer = offers.find((x) => String(x.item_id) === String(l.legacy_item_id) && Date.parse(x.sent_at) <= soldAt && soldAt <= Date.parse(x.expires_at));
    const ad = -Number(l.ad_fees || 0);
    let g;
    if (promos.length) {
      const p = promos[0];
      const id = String(p.promotionId || p.description).replace(/@.*$/, '');
      g = group(`promo:${id}`, saleName.get(id) || p.description || 'Discount', 'discount');
      g.discount += promos.reduce((a, x) => a + num(x.discountAmount), 0);
    } else if (offer) g = group(OFFERS, 'Offer to watchers', 'offer');
    else if (ad > 0) g = group(ADS, 'Promoted Listings', 'ads');
    else g = group(NONE, 'No promotion', 'none');
    g.sales += 1; g.items += Number(l.quantity) || 1; g.revenue += Number(l.item_price) || 0; g.ad_fees += ad > 0 ? ad : 0;
    if (g.examples.length < 5) g.examples.push({ title: l.title, price: Number(l.item_price) || 0, sold_at: l.sold_at });
  }
  const out = [...groups.values()].map((g) => ({ ...g, revenue: round2(g.revenue), discount: round2(g.discount), ad_fees: round2(g.ad_fees), avg_sale: g.sales ? round2(g.revenue / g.sales) : 0 }))
    .sort((a, b) => (a.kind === 'none') - (b.kind === 'none') || b.revenue - a.revenue);
  const total = out.reduce((a, g) => a + g.revenue, 0);
  const lastSync = orders.map((o) => o.updated_at).filter(Boolean).sort().pop() || null;
  return {
    days: d, sales: lines.length, revenue: round2(total),
    promoted_share: total ? Math.round((out.filter((g) => g.kind !== 'none').reduce((a, g) => a + g.revenue, 0) / total) * 100) : 0,
    groups: out,
    offers_sent: { listings: offersSent.length, buyers: offersSent.reduce((a, o) => a + (o.buyers || 0), 0) },
    orders_synced_at: lastSync,
  };
}

// eBay's own numbers per discount (sales, orders, total discount, sales lift). Empty when the seller
// has no discounts; never throws for a seller without access (returns a note instead).
export async function ebayPromotionReport({ token, fetchImpl = fetch }) {
  const res = await fetchImpl(`${MARKETING}/promotion_report?marketplace_id=EBAY_US&limit=200`, { headers: headers(token) });
  if (res.status === 204) return { promotions: [] };
  if (!res.ok) { const e = await ebayError(res); return { promotions: [], note: needsReconnect(e) ? 'Reconnect eBay to see eBay\'s numbers for each discount.' : `eBay's discount report isn't available: ${e.message}` }; }
  const j = await res.json().catch(() => ({}));
  return {
    promotions: (j.promotionReports || []).map((r) => ({
      id: String(r.promotionId || '').replace(/@.*$/, ''), type: r.promotionType,
      sales: num(r.promotionSale), total_sales: num(r.totalSale), orders: Number(r.numberOfOrdersSold) || 0,
      items: Number(r.itemsSoldQuantity) || 0, discount: num(r.totalDiscount),
      lift_pct: r.percentageSalesLift != null ? Number(r.percentageSalesLift) : null,
    })),
  };
}
