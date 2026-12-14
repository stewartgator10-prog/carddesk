// Seller sign-in adapter for the Repricer.
// Uses the CardDesk login (Supabase) to identify the user and their linked eBay account.
// If the user hasn't connected eBay yet, the Repricer falls back to demo mode with sample
// listings, and nothing is sent to eBay.
import { requireUser } from './auth.js';
import { getSupabaseAdmin, getAccount, getSellerAccessToken } from './ebay-seller.js';

// Returns { response } when the request must be rejected (not signed in), otherwise a context:
// { connected: false, reason } or { connected: true, userId, admin, token? }.
// The eBay token is only fetched (and refreshed) when withToken is set, i.e. for price pushes.
export async function getSellerContext(req, { withToken = false } = {}) {
  const auth = await requireUser(req);
  if (auth instanceof Response) return { response: auth };
  const userId = auth.user.id;
  const admin = getSupabaseAdmin();
  const account = await getAccount(admin, userId);
  if (!account) return { connected: false, reason: 'ebay_not_connected' };
  if (!withToken) return { connected: true, userId, admin };
  try {
    const token = await getSellerAccessToken(admin, userId);
    return { connected: true, userId, admin, token };
  } catch (err) {
    if (err.code === 'EBAY_NOT_CONNECTED') return { connected: false, reason: 'ebay_not_connected' };
    if (err.code === 'EBAY_RECONNECT') return { connected: false, reason: 'ebay_reconnect', error: err.message };
    throw err;
  }
}

export async function listActiveListings(ctx) {
  if (!ctx.connected) return DEMO_LISTINGS;
  const { data, error } = await ctx.admin
    .from('ebay_listings')
    .select('item_id, sku, title, price, quantity_available, image_url, view_url, listing_type, watch_count, start_time, best_offer, promo_rate, sale_id, sale_pct, sale_ends_at, ship_promo, ship_discount_id')
    .eq('user_id', ctx.userId)
    .eq('status', 'Active')
    .order('title');
  if (error) throw new Error(error.message);
  // Automatic comps (TCGplayer market + live eBay competition), when they've been refreshed.
  const { data: market } = await ctx.admin.from('listing_market')
    .select('item_id, market_price, catalog_source, catalog_name, catalog_set, catalog_number, market_at, comp_low, comp_median, comp_count, comp_items, comp_at, parsed')
    .eq('user_id', ctx.userId);
  const m = new Map((market || []).map(r => [r.item_id, r]));
  return data.map(r => {
    const x = m.get(r.item_id);
    return {
      itemId: r.item_id, sku: r.sku, title: r.title, price: Number(r.price),
      quantity: r.quantity_available, image: r.image_url, url: r.view_url,
      listingType: r.listing_type, watchers: r.watch_count, startTime: r.start_time, bestOffer: r.best_offer ?? null,
      promoRate: r.promo_rate != null ? Number(r.promo_rate) : null,
      shipDeal: r.ship_promo === true || !!r.ship_discount_id ? { promo: r.ship_promo === true, rule: r.ship_discount_id || null } : null,
      sale: r.sale_id && r.sale_ends_at && Date.parse(r.sale_ends_at) > Date.now() ? { id: r.sale_id, pct: r.sale_pct, endsAt: r.sale_ends_at } : null,
      market: x?.market_price != null ? { price: Number(x.market_price), source: x.catalog_source, name: x.catalog_name, set: x.catalog_set, number: x.catalog_number, at: x.market_at } : null,
      comp: x?.comp_at ? { low: x.comp_low != null ? Number(x.comp_low) : null, median: x.comp_median != null ? Number(x.comp_median) : null, count: x.comp_count || 0, items: x.comp_items || [], at: x.comp_at } : null,
      card: x?.parsed ? { name: x.parsed.card_name, number: x.parsed.collector_number, language: x.parsed.language, isSingle: x.parsed.is_single_card } : null,
    };
  });
}

// A new price takes the listing out of any sale on eBay, so the sale is cleared here too.
export async function recordPriceChanges(ctx, results, changes) {
  if (!ctx.connected) return;
  const byId = new Map(changes.map(c => [String(c.itemId), c]));
  const ok = results.filter(r => r.ok);
  if (ok.length) {
    await Promise.all(ok.map(r => ctx.admin.from('ebay_listings')
      .update({ price: r.price, ...(r.bestOffer ? { best_offer: true } : {}), sale_id: null, sale_pct: null, sale_ends_at: null }).eq('user_id', ctx.userId).eq('item_id', r.itemId)));
  }
  await ctx.admin.from('price_changes').insert(results.map(r => {
    const c = byId.get(String(r.itemId)) || {};
    return {
      user_id: ctx.userId, item_id: r.itemId, sku: c.sku || null,
      old_price: c.oldPrice ?? null, new_price: c.newPrice, applied: r.ok,
      error: r.error, reason: c.reason || null,
    };
  }));
}

// GUESS: sample listings so the screen is usable before sign-in exists. Not real data.
const DEMO_LISTINGS = [
  { itemId: 'DEMO-1001', sku: null, title: 'Charizard VMAX 020/189 Darkness Ablaze Pokemon NM', price: 54.99, quantity: 1, watchers: 6, listingType: 'FixedPriceItem', startTime: '2026-10-02' },
  { itemId: 'DEMO-1002', sku: null, title: 'Umbreon VMAX Alt Art 215/203 Evolving Skies PSA 10', price: 899.0, quantity: 1, watchers: 21, listingType: 'FixedPriceItem', startTime: '2026-11-01' },
  { itemId: 'DEMO-1003', sku: 'PK-PIK-025', title: 'Pikachu VMAX 044/185 Vivid Voltage Rainbow NM', price: 12.5, quantity: 3, watchers: 0, listingType: 'FixedPriceItem', startTime: '2026-08-14' },
  { itemId: 'DEMO-1004', sku: null, title: 'MTG Ragavan, Nimble Pilferer Modern Horizons 2 LP', price: 41.0, quantity: 1, watchers: 2, listingType: 'FixedPriceItem', startTime: '2026-09-20' },
  { itemId: 'DEMO-1005', sku: null, title: 'Mew ex 151 Special Illustration Rare 205/165 NM', price: 74.0, quantity: 1, watchers: 4, listingType: 'FixedPriceItem', startTime: '2026-11-15' },
  { itemId: 'DEMO-1006', sku: null, title: 'Lugia V Alt Art 186/195 Silver Tempest Auction', price: 60.0, quantity: 1, watchers: 9, listingType: 'Chinese', startTime: '2026-11-20' },
];
