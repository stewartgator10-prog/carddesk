// netlify/lib/mcp-tools.js
// The CardDesk tools an AI agent (the Claude app, via the MCP connector) can call.
// Every tool acts as the signed-in seller and reuses the same rules as the app's screens:
// the eBay check before publishing, the "this exact listing passed" signature, the monthly
// AI budget, server-side price limits. Handlers are plain functions so they can be tested.
import { buildTitle, buildDescription, suggestPrice, REVIEW_LABELS, listingPhotoPaths } from './snap-logic.js';
import { checkSnapItem, publishSnapItem } from './ebay-listing.js';
import { summarizePnl } from './pnl.js';
import { monthStart, MODEL_LABELS } from './ai-usage.js';
import { sendToSnap, recheckAlerts } from './collection.js';
import { setBestOffer, revisePrices } from './trading-price.js';
import { recordPriceChanges } from './seller-adapter.js';
import { readRateLimits, dailyCallPlan, headroom } from './ebay-quota.js';
import { getAppToken } from './ebay-browse.js';
import { autoCrop, undoEdit, setPhotoOrder, pushPhotosToEbay, photosOutOfDate } from './snap-photos.js';
import { validateChanges, checkAgainstListings, retierForUser, withShippingNotes } from '../functions/seller-reprice.js';
import { promoteListings, unpromoteListings, startSale, endSale, listSales } from './ebay-promotions.js';
import { findWatched, sendWatcherOffers, promotionResults, ebayPromotionReport } from './ebay-offers.js';
import { buildPromotion, createPromotion, listPromotions, changePromotion, resolveTarget } from './ebay-discounts.js';
import { getShippingRules, saveShippingRule, applyShippingRules, shippingGroups, buildRuleXml } from './ebay-shipping-discounts.js';

export const MAX_CHECK_PER_CALL = 6;     // each check uploads photos + calls eBay; keeps a call well under the time limit
export const MAX_PUBLISH_PER_CALL = 10;
const CONDITIONS = ['NM', 'LP', 'MP', 'HP', 'DMG'];
const FINISHES = ['normal', 'holo', 'reverse_holo', 'foil', 'unknown'];
const LISTING_FIELDS = ['title', 'price', 'condition', 'finish', 'card_name', 'catalog_set', 'catalog_number', 'misprint_confirmed'];

const round2 = (n) => Math.round(n * 100) / 100;
async function must(p) { const { data, error } = await p; if (error) throw new Error(error.message); return data; }
const toolError = (message) => Object.assign(new Error(message), { toolError: true });

export function cardView(it) {
  return {
    id: it.id,
    status: it.status,
    title: it.title,
    card: { name: it.card_name, set: it.catalog_set || it.set_name, number: it.catalog_number || it.collector_number, finish: it.finish, condition: it.condition, language: it.language, game: it.game },
    price: it.price != null ? Number(it.price) : null,
    market_price: it.market_price != null ? Number(it.market_price) : null,
    suggested_price: it.suggested_price != null ? Number(it.suggested_price) : null,
    cost: it.cost_basis != null ? Number(it.cost_basis) : null,
    ai_confidence: it.confidence != null ? Number(it.confidence) : null,
    flags: (it.review_reasons || []).map((r) => REVIEW_LABELS[r] || r),
    possible_misprint: it.misprint_flag ? (it.misprint_notes || 'yes') : null,
    misprint_confirmed: !!it.misprint_confirmed,
    photo_count: listingPhotoPaths(it).length,
    photos_straightened: Object.keys(it.photo_edits || {}).length,
    photos_not_on_ebay_yet: photosOutOfDate(it),
    ebay_check: it.publish_state ? {
      state: it.publish_state, passed: it.publish_check?.ok ?? null, errors: it.publish_check?.errors || [],
      warnings: it.publish_check?.warnings || [], listing_fee: it.publish_check?.fees?.total ?? null, error: it.publish_error || null,
    } : null,
    ebay_url: it.ebay_url || null,
    error: it.error || null,
  };
}

async function ownCards(db, userId, ids) {
  if (!Array.isArray(ids) || !ids.length) throw toolError('Give at least one card id (from list_cards).');
  const rows = await must(db.from('snap_items').select('*').eq('user_id', userId).in('id', ids));
  const found = new Set(rows.map((r) => r.id));
  return { rows, missing: ids.filter((id) => !found.has(id)) };
}

async function patchCard(db, userId, card, patch) {
  if (['checked', 'check_failed'].includes(card.publish_state) && LISTING_FIELDS.some((k) => k in patch && patch[k] !== card[k])) {
    Object.assign(patch, { publish_state: null, publish_check: null }); // the old check no longer describes this listing
  }
  await must(db.from('snap_items').update(patch).eq('user_id', userId).eq('id', card.id));
  return { ...card, ...patch };
}

// ---------- read ----------
export async function queueSummary({ db, userId, origin }) {
  const rows = await must(db.from('snap_items').select('status, publish_state, publish_check').eq('user_id', userId));
  const counts = {};
  for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;
  const approved = rows.filter((r) => r.status === 'approved');
  const usage = await must(db.from('api_usage').select('cost_usd').eq('user_id', userId).gte('created_at', monthStart()));
  const settingsRow = await must(db.from('settings').select('data').eq('user_id', userId).maybeSingle());
  const acct = await must(db.from('ebay_accounts').select('listing_templates').eq('user_id', userId).maybeSingle());
  return {
    cards_by_status: counts,
    approved_ready_to_publish: approved.filter((r) => r.publish_state === 'checked' && r.publish_check?.ok).length,
    approved_needing_check: approved.filter((r) => r.publish_state !== 'checked').length,
    ai_spend_this_month_usd: round2(usage.reduce((s, r) => s + Number(r.cost_usd || 0), 0)),
    ai_monthly_budget_usd: Number(settingsRow?.data?.aiMonthlyBudget ?? 25),
    ebay_connected: !!acct,
    ebay_listing_setup_learned: !!acct?.listing_templates,
    snap_photos_url: `${origin}/?tab=snap`,
    note: 'Photos are taken in the CardDesk Snap tab on a phone (snap_photos_url); cards appear here once identified.',
  };
}

export async function listCards({ db, userId }, { status = 'open', limit = 25, flagged_only = false } = {}) {
  let q = db.from('snap_items').select('*').eq('user_id', userId);
  if (status === 'open') q = q.in('status', ['uploaded', 'identifying', 'ready', 'needs_review', 'failed', 'approved']);
  else q = q.eq('status', status);
  let rows = await must(q.order('created_at', { ascending: false }).limit(Math.min(Math.max(Number(limit) || 25, 1), 100)));
  if (flagged_only) rows = rows.filter((r) => (r.review_reasons || []).length || r.misprint_flag);
  return { count: rows.length, cards: rows.map(cardView) };
}

export async function profitReport({ db, userId }, { days = 30 } = {}) {
  const since = new Date(Date.now() - Math.min(Math.max(Number(days) || 30, 1), 3650) * 864e5).toISOString();
  const lines = await must(db.from('ebay_order_lines').select('*').eq('user_id', userId).gte('sold_at', since));
  const orders = await must(db.from('ebay_orders').select('order_id, cancel_state').eq('user_id', userId));
  const overhead = await must(db.from('ebay_transactions').select('transaction_type, amount, order_id, transaction_date').eq('user_id', userId).is('order_id', null).gte('transaction_date', since));
  const cancelled = new Set(orders.filter((o) => o.cancel_state === 'CANCELED').map((o) => o.order_id));
  const counted = (l) => ['auto', 'confirmed'].includes(l.match_status);
  const rows = lines.map((l) => ({
    ...l, gross: Number(l.gross) || 0, fees: Number(l.fees) || 0, shipping_label: Number(l.shipping_label) || 0, ad_fees: Number(l.ad_fees) || 0,
    refunds: Number(l.refunds) || 0, other: Number(l.other) || 0, net_payout: Number(l.net_payout) || 0,
    cost_basis: counted(l) && l.cost_basis != null ? Number(l.cost_basis) : null, profit: counted(l) && l.profit != null ? Number(l.profit) : null,
    cancelled: cancelled.has(l.order_id),
  }));
  const s = summarizePnl(rows, overhead.map((t) => ({ ...t, amount: Number(t.amount) })));
  const withProfit = rows.filter((r) => r.profit != null && !r.cancelled).sort((a, b) => b.profit - a.profit);
  const brief = (r) => ({ title: r.title, sold: String(r.sold_at || '').slice(0, 10), sold_for: r.gross, net: r.net_payout, cost: r.cost_basis, profit: r.profit, cost_estimated: !!r.cost_estimated });
  return {
    period_days: Number(days) || 30,
    orders: s.orders, gross_sales: s.gross, ebay_fees: s.fees, shipping_labels: s.shipping_label, ad_fees: s.ad_fees, refunds: s.refunds,
    net_payout: s.net_payout, cost_of_cards: s.cost, profit_on_sales: s.profit, store_costs: s.overhead, profit_after_store_costs: s.profit_after_overhead,
    sales_missing_cost: s.missing_cost, sales_with_estimated_cost: rows.filter((r) => r.cost_estimated && r.profit != null).length,
    best_sales: withProfit.slice(0, 5).map(brief),
    worst_sales: withProfit.slice(-5).reverse().map(brief),
    note: s.missing_cost ? 'Profit only counts sales whose card cost is known; the rest are listed in sales_missing_cost. Costs can be added in Inventory → Costs.' : undefined,
  };
}

export async function feeReport({ db, userId }) {
  const rows = await must(db.from('api_usage').select('model, purpose, cost_usd, ok').eq('user_id', userId).gte('created_at', monthStart()));
  const by = (k) => Object.values(rows.reduce((m, r) => { const key = r[k]; m[key] = m[key] || { [k]: k === 'model' ? (MODEL_LABELS[key] || key) : key, calls: 0, cost_usd: 0 }; m[key].calls += 1; m[key].cost_usd = round2(m[key].cost_usd + Number(r.cost_usd || 0)); return m; }, {}));
  return { month_to_date_usd: round2(rows.reduce((s, r) => s + Number(r.cost_usd || 0), 0)), calls: rows.length, failed_calls: rows.filter((r) => !r.ok).length, by_model: by('model'), by_use: by('purpose'), note: 'Estimated from Anthropic list prices; the Anthropic invoice is final.' };
}

// ---------- edit ----------
export async function updateCards({ db, userId }, { updates }) {
  if (!Array.isArray(updates) || !updates.length || updates.length > 100) throw toolError('updates must be a list of 1 to 100 changes.');
  const { rows, missing } = await ownCards(db, userId, updates.map((u) => u.id));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const results = [];
  for (const u of updates) {
    const card = byId.get(u.id);
    if (!card) { results.push({ id: u.id, ok: false, error: 'not found' }); continue; }
    if (['listed', 'discarded'].includes(card.status)) { results.push({ id: u.id, ok: false, error: `card is ${card.status}` }); continue; }
    const patch = {};
    if (u.price !== undefined) {
      const p = round2(Number(u.price));
      if (!(p >= 0.99 && p <= 100000)) { results.push({ id: u.id, ok: false, error: 'price must be between $0.99 and $100,000' }); continue; }
      patch.price = p;
    }
    if (u.condition !== undefined) { if (!CONDITIONS.includes(u.condition)) { results.push({ id: u.id, ok: false, error: `condition must be one of ${CONDITIONS.join(', ')}` }); continue; } patch.condition = u.condition; }
    if (u.finish !== undefined) { if (!FINISHES.includes(u.finish)) { results.push({ id: u.id, ok: false, error: `finish must be one of ${FINISHES.join(', ')}` }); continue; } patch.finish = u.finish; }
    if (u.card_name !== undefined) patch.card_name = String(u.card_name).slice(0, 120);
    if (u.set !== undefined) patch.catalog_set = String(u.set).slice(0, 120);
    if (u.number !== undefined) patch.catalog_number = String(u.number).slice(0, 30);
    if (u.misprint_confirmed !== undefined) patch.misprint_confirmed = !!u.misprint_confirmed;
    if (u.cost !== undefined) {
      if (u.cost === null) Object.assign(patch, { cost_basis: null, cost_source: null, purchase_id: null });
      else { const c = Number(u.cost); if (!(c >= 0 && c <= 1_000_000)) { results.push({ id: u.id, ok: false, error: 'cost must be 0 or more' }); continue; } Object.assign(patch, { cost_basis: round2(c), cost_source: 'entered', purchase_id: null }); }
    }
    if (u.title !== undefined) patch.title = String(u.title).slice(0, 80);
    else if (u.rebuild_title || ['card_name', 'catalog_set', 'catalog_number', 'finish', 'condition', 'misprint_confirmed'].some((k) => k in patch)) { patch.title = buildTitle({ ...card, ...patch }); patch.description = buildDescription({ ...card, ...patch }); }
    const after = await patchCard(db, userId, card, patch);
    results.push({ id: u.id, ok: true, card: cardView(after) });
  }
  return { updated: results.filter((r) => r.ok).length, results, missing };
}

export async function repriceCards({ db, userId, settings }, { ids, markup_pct }) {
  const pct = Number(markup_pct);
  if (!Number.isFinite(pct) || pct < -90 || pct > 1000) throw toolError('markup_pct must be a number between -90 and 1000.');
  const { rows, missing } = await ownCards(db, userId, ids);
  const results = [];
  for (const card of rows) {
    if (['listed', 'discarded'].includes(card.status)) { results.push({ id: card.id, ok: false, error: `card is ${card.status}` }); continue; }
    if (card.market_price == null) { results.push({ id: card.id, ok: false, error: 'no market price for this card' }); continue; }
    const price = suggestPrice(Number(card.market_price), { ...settings, snapMarkupPct: pct });
    const after = await patchCard(db, userId, card, { price });
    results.push({ id: card.id, ok: true, title: card.title, market: Number(card.market_price), old_price: card.price != null ? Number(card.price) : null, new_price: after.price });
  }
  return { repriced: results.filter((r) => r.ok).length, rule: `market ${pct >= 0 ? '+' : ''}${pct}%, then your minimum and price ending`, results, missing };
}

export async function approveCards({ db, userId }, { ids, acknowledge_flags = false }) {
  const { rows, missing } = await ownCards(db, userId, ids);
  const results = [];
  for (const card of rows) {
    if (!['ready', 'needs_review'].includes(card.status)) { results.push({ id: card.id, ok: false, error: `card is ${card.status}` }); continue; }
    if (!(Number(card.price) >= 0.99) || !card.title) { results.push({ id: card.id, ok: false, error: 'needs a title and a price of at least $0.99 first' }); continue; }
    const flags = (card.review_reasons || []).map((r) => REVIEW_LABELS[r] || r);
    if (flags.length && !acknowledge_flags) { results.push({ id: card.id, ok: false, error: `flagged for review (${flags.join('; ')}). Show the user and approve again with acknowledge_flags=true only if they agree.` }); continue; }
    await patchCard(db, userId, card, { status: 'approved' });
    results.push({ id: card.id, ok: true, title: card.title, price: Number(card.price) });
  }
  return { approved: results.filter((r) => r.ok).length, results, missing };
}

export async function discardCards({ db, userId }, { ids }) {
  const { rows, missing } = await ownCards(db, userId, ids);
  const results = [];
  for (const card of rows) {
    if (card.status === 'listed') { results.push({ id: card.id, ok: false, error: 'already listed on eBay; end the listing on eBay instead' }); continue; }
    await patchCard(db, userId, card, { status: 'discarded' });
    results.push({ id: card.id, ok: true });
  }
  return { discarded: results.filter((r) => r.ok).length, results, missing };
}

// ---------- eBay ----------
export async function checkCards({ db, userId, getToken, settings, deps = {} }, { ids }) {
  if (!Array.isArray(ids) || !ids.length) throw toolError('Give the ids of approved cards to check.');
  if (ids.length > MAX_CHECK_PER_CALL) throw toolError(`Check at most ${MAX_CHECK_PER_CALL} cards per call; call again for the rest.`);
  const { rows, missing } = await ownCards(db, userId, ids);
  const token = await getToken();
  const results = [];
  for (const card of rows) {
    try {
      const after = await (deps.checkSnapItem || checkSnapItem)({ db, userId, token, item: card, settings, ...(deps.call ? { call: deps.call } : {}), ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) });
      results.push({ id: card.id, title: card.title, passed: !!after.publish_check?.ok, errors: after.publish_check?.errors || [], warnings: after.publish_check?.warnings || [], listing_fee: after.publish_check?.fees?.total ?? null });
    } catch (err) {
      results.push({ id: card.id, title: card.title, passed: false, errors: [err.message] });
    }
  }
  return { checked: results.length, passed: results.filter((r) => r.passed).length, results, missing, note: 'Nothing was listed. Cards that passed can be published with publish_cards after the user confirms.' };
}

export async function publishCards({ db, userId, getToken, settings, deps = {} }, { ids, user_confirmed }) {
  if (user_confirmed !== true) throw toolError('Publishing puts live listings on eBay. First show the user each card\'s title and price, ask for a clear yes, then call again with user_confirmed=true.');
  if (!Array.isArray(ids) || !ids.length) throw toolError('Give the ids of checked cards to publish.');
  if (ids.length > MAX_PUBLISH_PER_CALL) throw toolError(`Publish at most ${MAX_PUBLISH_PER_CALL} cards per call.`);
  const { rows, missing } = await ownCards(db, userId, ids);
  const token = await getToken();
  const results = [];
  for (const card of rows) {
    try {
      const r = await (deps.publishSnapItem || publishSnapItem)({ db, userId, token, item: card, settings, ...(deps.call ? { call: deps.call } : {}) });
      results.push({ id: card.id, title: card.title, price: Number(card.price), listed: true, ebay_url: r.url });
    } catch (err) {
      results.push({ id: card.id, title: card.title, listed: false, error: err.message });
    }
  }
  return { published: results.filter((r) => r.listed).length, results, missing };
}

// ---------- collection ----------
const collectionView = (it) => ({
  id: it.id, status: it.status, name: it.card_name, game: it.game,
  set: it.catalog_set || it.set_name || null, number: it.catalog_number || it.collector_number || null, rarity: it.rarity || null,
  condition: it.graded ? `${it.grader || ''} ${it.grade || ''}`.trim() || 'graded' : it.condition, quantity: it.quantity || 1,
  value_each: it.market_price != null ? Number(it.market_price) : null, value_source: it.market_source || null,
  value_when_added: it.value_at_add != null ? Number(it.value_at_add) : null, cost_each: it.cost != null ? Number(it.cost) : null,
  change_pct: (() => {
    const base = it.cost != null && Number(it.cost) > 0 ? Number(it.cost) : Number(it.value_at_add);
    return base > 0 && it.market_price != null ? round2(((Number(it.market_price) - base) / base) * 100) : null;
  })(),
  target_price: it.target_price != null ? Number(it.target_price) : null, target_pct: it.target_pct != null ? Number(it.target_pct) : null,
  alert: it.alert_state === 'active' ? it.alert_reason : null, flags: it.flags || [],
});

export async function collectionSummary({ db, userId }) {
  const rows = await must(db.from('collection_items').select('*').eq('user_id', userId));
  const held = rows.filter((r) => r.status === 'held');
  const sum = (f) => round2(held.reduce((t, r) => t + (f(r) ?? 0) * (r.quantity || 1), 0));
  const settings = await must(db.from('settings').select('data').eq('user_id', userId).maybeSingle());
  return {
    cards_held: held.reduce((t, r) => t + (r.quantity || 1), 0),
    value: sum((r) => (r.market_price != null ? Number(r.market_price) : null)),
    value_when_added: sum((r) => (r.value_at_add != null ? Number(r.value_at_add) : null)),
    paid: sum((r) => (r.cost != null ? Number(r.cost) : null)), cards_with_cost: held.filter((r) => r.cost != null).length,
    default_alert_pct: Number(settings?.data?.collectionAlertPct ?? 25),
    ready_to_review: held.filter((r) => r.alert_state === 'active').map(collectionView),
    sent_to_listing: rows.filter((r) => r.status === 'listing').length,
    note: 'Cards are added by scanning them in the CardDesk Collection tab on a phone. Values update nightly.',
  };
}

export async function listCollection({ db, userId }, { filter = 'held', search = '', limit = 50 } = {}) {
  let rows = await must(db.from('collection_items').select('*').eq('user_id', userId));
  rows = rows.filter((r) => (filter === 'alerts' ? r.status === 'held' && r.alert_state === 'active' : filter === 'all' ? r.status !== 'removed' : r.status === filter));
  if (search) { const q = String(search).toLowerCase(); rows = rows.filter((r) => `${r.card_name} ${r.catalog_set || r.set_name} ${r.collector_number}`.toLowerCase().includes(q)); }
  rows.sort((a, b) => (Number(b.market_price) || 0) * (b.quantity || 1) - (Number(a.market_price) || 0) * (a.quantity || 1));
  return { count: rows.length, items: rows.slice(0, Math.min(Math.max(1, limit), 200)).map(collectionView) };
}

export async function updateCollection({ db, userId }, { updates }) {
  const ids = (updates || []).map((u) => u.id);
  if (!ids.length) throw toolError('Give at least one update with an id from list_collection.');
  const rows = await must(db.from('collection_items').select('*').eq('user_id', userId).in('id', ids));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const results = [];
  const money = (v, name) => { if (v === null) return null; const n = Number(v); if (!(n >= 0 && n <= 1_000_000)) throw toolError(`${name} must be between 0 and 1,000,000, or null to clear.`); return round2(n); };
  for (const u of updates) {
    const item = byId.get(u.id);
    if (!item || item.status === 'removed') { results.push({ id: u.id, ok: false, error: 'not found' }); continue; }
    const patch = {};
    try {
      if (u.cost !== undefined) patch.cost = money(u.cost, 'cost');
      if (u.target_price !== undefined) patch.target_price = money(u.target_price, 'target_price');
      if (u.target_pct !== undefined) { if (u.target_pct !== null && !(Number(u.target_pct) > 0 && Number(u.target_pct) <= 10000)) throw toolError('target_pct must be above 0, or null to use the default.'); patch.target_pct = u.target_pct === null ? null : Number(u.target_pct); }
      if (u.quantity !== undefined) { const q = Math.round(Number(u.quantity)); if (!(q >= 1 && q <= 10000)) throw toolError('quantity must be 1 or more.'); patch.quantity = q; }
    } catch (e) { results.push({ id: u.id, ok: false, error: e.message }); continue; }
    if (['cost', 'target_price', 'target_pct'].some((k) => k in patch)) patch.alert_state = 'none';   // re-evaluated below
    if (u.dismiss_alert) patch.alert_state = 'dismissed';
    if (Object.keys(patch).length) await must(db.from('collection_items').update(patch).eq('user_id', userId).eq('id', u.id));
    results.push({ id: u.id, ok: true });
  }
  const { active } = await recheckAlerts({ db, userId });
  return { updated: results.filter((r) => r.ok).length, results, ready_to_review_now: active };
}

export async function sendCollectionToListing({ db, userId }, { ids }) {
  if (!Array.isArray(ids) || !ids.length) throw toolError('Give at least one id from list_collection.');
  const results = [];
  for (const id of ids.slice(0, 25)) {
    try { results.push({ id, ok: true, ...(await sendToSnap({ db, userId, id })) }); } catch (e) { results.push({ id, ok: false, error: e.message }); }
  }
  return { sent: results.filter((r) => r.ok).length, results, note: 'Nothing is listed yet: the cards are in the Snap to List queue (list_cards). Approve, check_cards, then publish_cards with the user\'s yes.' };
}

// ---------- live eBay listings ----------
export async function listListings({ db, userId }, { search = '', limit = 50 } = {}) {
  let rows = await must(db.from('ebay_listings').select('item_id, title, price, listing_type, quantity_available, best_offer, view_url, start_time, promo_rate, sale_id, sale_pct, sale_ends_at').eq('user_id', userId).eq('status', 'Active'));
  if (search) { const q = String(search).toLowerCase(); rows = rows.filter((r) => String(r.title || '').toLowerCase().includes(q)); }
  const market = await must(db.from('listing_market').select('item_id, market_price, comp_low, comp_count').eq('user_id', userId));
  const m = new Map(market.map((x) => [x.item_id, x]));
  rows.sort((a, b) => String(a.title).localeCompare(String(b.title)));
  return {
    count: rows.length,
    listings: rows.slice(0, Math.min(Math.max(1, limit), 200)).map((r) => ({
      item_id: r.item_id, title: r.title, price: Number(r.price), buy_it_now: !r.listing_type || r.listing_type === 'FixedPriceItem',
      best_offer: r.best_offer ?? 'unknown', quantity: r.quantity_available, url: r.view_url,
      tcgplayer_market: m.get(r.item_id)?.market_price != null ? Number(m.get(r.item_id).market_price) : null,
      ebay_low_competitor: m.get(r.item_id)?.comp_low != null ? Number(m.get(r.item_id).comp_low) : null,
      promoted_ad_rate: r.promo_rate != null ? Number(r.promo_rate) : null,
      sale: r.sale_id && r.sale_ends_at && Date.parse(r.sale_ends_at) > Date.now() ? { sale_id: r.sale_id, percent_off: r.sale_pct, ends_at: r.sale_ends_at } : null,
    })),
  };
}

async function ownListings(db, userId, itemIds) {
  const rows = await must(db.from('ebay_listings').select('item_id, title, price, status, listing_type').eq('user_id', userId).in('item_id', itemIds.map(String)));
  return new Map(rows.map((r) => [String(r.item_id), r]));
}

export async function setListingsBestOffer({ db, userId, getToken, settings, deps = {} }, { item_ids, enabled, user_confirmed }) {
  if (user_confirmed !== true) throw toolError('This changes live eBay listings. Tell the user which listings will have Best Offer turned ' + (enabled ? 'on (offers at 90% of the price and up accepted, lower ones declined)' : 'off') + ', get a clear yes, then call again with user_confirmed=true.');
  const ids = [...new Set((item_ids || []).map(String))].slice(0, 25);
  if (!ids.length) throw toolError('Give at least one item_id from list_listings.');
  const own = await ownListings(db, userId, ids);
  const token = await getToken();
  const pct = Number(settings?.snapBestOfferPct ?? 10);
  const results = [];
  for (const id of ids) {
    const l = own.get(id);
    if (!l || l.status !== 'Active') { results.push({ item_id: id, ok: false, error: 'not one of your active listings' }); continue; }
    if (l.listing_type && l.listing_type !== 'FixedPriceItem') { results.push({ item_id: id, ok: false, error: 'auction: Best Offer is for Buy It Now only' }); continue; }
    try {
      const r = await (deps.setBestOffer || setBestOffer)(token, { itemId: id, enabled: !!enabled, price: Number(l.price), pct });
      await must(db.from('ebay_listings').update({ best_offer: !!enabled }).eq('user_id', userId).eq('item_id', id));
      results.push({ item_id: id, ok: true, best_offer: !!enabled, auto_accept_at: r.accept, auto_decline_below: r.accept });
    } catch (e) { results.push({ item_id: id, ok: false, error: e.message }); }
  }
  return { changed: results.filter((r) => r.ok).length, results };
}

export async function changeListingPrices({ db, userId, getToken, deps = {} }, { changes, user_confirmed, confirm_large_changes = false }) {
  if (user_confirmed !== true) throw toolError('This changes prices on live eBay listings. Show the user each listing with its old and new price (a price that crosses the shipping cutoff, $20 by default, also moves the listing to the envelope or parcel shipping policy), get a clear yes, then call again with user_confirmed=true.');
  const list = (changes || []).slice(0, 25).map((c) => ({ itemId: String(c.item_id), newPrice: Math.round(Number(c.new_price) * 100) / 100, reason: 'agent' }));
  const problem = validateChanges(list);
  if (problem) throw toolError(problem);
  const own = await ownListings(db, userId, list.map((c) => c.itemId));
  const listings = [...own.values()];
  for (const c of list) c.oldPrice = own.get(c.itemId) ? Number(own.get(c.itemId).price) : null;
  const refused = checkAgainstListings(list, listings, { confirmLargeChanges: confirm_large_changes === true });
  if (refused) throw toolError(refused.replace('Send confirmLargeChanges: true if they are intended.', 'If the user confirmed these big changes specifically, call again with confirm_large_changes=true.'));
  const token = await getToken();
  const results = await (deps.revisePrices || revisePrices)(token, list);
  // A change across the shipping cutoff ($20) moves the listing to the envelope or parcel policy.
  const shipping = await retierForUser(db, userId, token, list, results, { call: deps.tradingCall });
  await recordPriceChanges({ connected: true, admin: db, userId }, results, list).catch(() => {});
  const noted = withShippingNotes(results, shipping);
  return {
    changed: results.filter((r) => r.ok).length,
    results: noted.map((r) => ({ item_id: r.itemId, ok: r.ok, price: r.price, error: r.error || null, notes: r.warnings?.length ? r.warnings : undefined })),
    shipping_moved: shipping.moved?.length ? shipping.moved.map((m) => ({ item_id: m.item_id, ok: m.ok, from: m.from.name, to: m.now?.name || m.to.name, error: m.error })) : undefined,
    shipping_error: shipping.error,
    note: 'If eBay refused a price because of Best Offer, set_best_offer with enabled=false (after the user\'s yes) and try again.',
  };
}

// ---------- promotions on live listings ----------
async function promoTargets(db, userId, item_ids, all_live) {
  if (all_live === true) {
    const rows = await must(db.from('ebay_listings').select('item_id').eq('user_id', userId).eq('status', 'Active'));
    return rows.map((r) => String(r.item_id));
  }
  const ids = [...new Set((item_ids || []).map(String))];
  if (!ids.length) throw toolError('Give item_ids from list_listings, or all_live=true for every live listing.');
  return ids;
}
const promoErr = (e) => { if (e.toolError) throw e; throw toolError(e.message); };
const promoCap = (ids) => { if (ids.length > MAX_PROMO_PER_CALL) throw toolError(`Up to ${MAX_PROMO_PER_CALL} listings per call; call again for the rest.`); return ids; };
export const MAX_PROMO_PER_CALL = 500;

export async function promoteListingsTool({ db, userId, getToken, deps = {} }, { item_ids, all_live = false, ad_rate, user_confirmed }) {
  const off = ad_rate === 'off' || ad_rate === 0 || ad_rate === null;
  if (user_confirmed !== true) {
    throw toolError(off
      ? 'This turns Promoted Listings off on live eBay listings. Tell the user which listings, get a clear yes, then call again with user_confirmed=true.'
      : 'This turns on Promoted Listings (eBay ads) for live listings. eBay charges the ad rate as a % of the sale price, only when a promoted listing sells. Tell the user which listings and the ad rate, get a clear yes, then call again with user_confirmed=true.');
  }
  const ids = promoCap(await promoTargets(db, userId, item_ids, all_live));
  if (!ids.length) return { changed: 0, results: [], note: 'No live listings.' };
  const lib = { db, userId, token: await getToken(), fetchImpl: deps.fetchImpl || fetch };
  try {
    return off ? await unpromoteListings(lib, { itemIds: ids }) : await promoteListings(lib, { itemIds: ids, rate: ad_rate });
  } catch (e) { return promoErr(e); }
}

export async function startSaleTool({ db, userId, getToken, deps = {} }, { item_ids, all_live = false, percent_off, days, name, user_confirmed }) {
  if (user_confirmed !== true) throw toolError('This puts live eBay listings on sale: buyers see the price cut with the old price crossed out. Tell the user which listings, the % off and how many days, and that changing the price of a card in the sale takes it out of the sale. Get a clear yes, then call again with user_confirmed=true.');
  const ids = promoCap(await promoTargets(db, userId, item_ids, all_live));
  if (!ids.length) return { started: false, results: [], note: 'No live listings.' };
  const lib = { db, userId, token: await getToken(), fetchImpl: deps.fetchImpl || fetch };
  try { return await startSale(lib, { itemIds: ids, pct: percent_off, days, name }); } catch (e) { return promoErr(e); }
}

export async function endSaleTool({ db, userId, getToken, deps = {} }, { sale_id, user_confirmed }) {
  if (user_confirmed !== true) throw toolError('This ends a sale on live eBay listings early. Tell the user which sale, get a clear yes, then call again with user_confirmed=true.');
  const lib = { db, userId, token: await getToken(), fetchImpl: deps.fetchImpl || fetch };
  try { return await endSale(lib, { saleId: sale_id }); } catch (e) { return promoErr(e); }
}

export async function listSalesTool({ db, userId }) {
  const sales = await listSales({ db, userId });
  return { count: sales.length, sales: sales.map(({ item_ids, ...s }) => ({ ...s, sale_id: s.id, item_ids })) };
}

// ---------- offers to watchers, and promotion results ----------
export async function findWatchedTool({ db, userId, getToken, deps = {} }) {
  const lib = { db, userId, token: await getToken(), fetchImpl: deps.fetchImpl || fetch };
  try { return await findWatched(lib); } catch (e) { return promoErr(e); }
}

export async function sendWatcherOffersTool({ db, userId, getToken, deps = {} }, { offers, message, user_confirmed }) {
  if (user_confirmed !== true) throw toolError('This sends offers to real eBay buyers who are watching these listings (or have them in their cart). Each offer lasts 2 days and the listing price stays the same. Tell the user each listing with its offer (% off or price) and any message, get a clear yes, then call again with user_confirmed=true.');
  const list = (offers || []).map((o) => ({ itemId: String(o.item_id), pct: o.percent_off, price: o.price }));
  const lib = { db, userId, token: await getToken(), fetchImpl: deps.fetchImpl || fetch };
  try { return await sendWatcherOffers(lib, { offers: list, message }); } catch (e) { return promoErr(e); }
}

export async function promotionResultsTool({ db, userId, getToken, deps = {} }, { days = 30 } = {}) {
  const results = await promotionResults({ db, userId, days });
  let ebay = { promotions: [] };
  try { ebay = await ebayPromotionReport({ token: await getToken(), fetchImpl: deps.fetchImpl || fetch }); } catch (e) { ebay = { promotions: [], note: e.message }; }
  return { ...results, ebay_discount_report: ebay };
}

// ---------- promotion builder ----------
// Flat connector arguments -> the builder's spec.
export function promotionSpec(a = {}) {
  const off = a.amount_off != null ? { amount: a.amount_off } : { pct: a.percent_off };
  const min = a.min_spend != null ? { amount: a.min_spend } : { quantity: a.min_items ?? 1 };
  const t = a.target || 'all';
  return {
    kind: a.kind, name: a.name, tagline: a.tagline, startsAt: a.starts_at, endsAt: a.ends_at, off, min,
    buy: a.buy, get: a.get, pct: a.percent_off ?? 100,
    tiers: (a.tiers || []).map((x) => ({ qty: x.items, pct: x.percent_off })),
    code: a.code, public: a.public !== false, budget: a.budget, maxDiscount: a.max_discount, perBuyer: a.uses_per_buyer,
    target: {
      type: t === 'category' ? 'rule' : t, itemIds: a.item_ids, category: a.category || 'ccg', minPrice: a.min_price, maxPrice: a.max_price,
      exclude: a.exclude_item_ids, excludeOver: a.leave_out_over,
    },
  };
}

export async function createPromotionTool({ db, userId, getToken, deps = {} }, args = {}) {
  const spec = promotionSpec(args);
  if (args.user_confirmed !== true) {
    // Check everything and show the plain summary, without touching eBay.
    let summary;
    try { const r = await resolveTarget(db, userId, spec.target); summary = buildPromotion({ ...spec, target: r.target }, { image: r.image }).summary; }
    catch (e) { throw toolError(e.message); }
    throw toolError(`Not created yet. This would put a live promotion on eBay:\n${summary}\nShow the user this, get a clear yes, then call again with the same arguments and user_confirmed=true.`);
  }
  const lib = { db, userId, token: await getToken(), fetchImpl: deps.fetchImpl || fetch };
  try { return await createPromotion(lib, spec); } catch (e) { return promoErr(e); }
}

export async function listPromotionsTool({ db, userId, getToken, deps = {} }, { status } = {}) {
  const lib = { db, userId, token: await getToken(), fetchImpl: deps.fetchImpl || fetch };
  try { const promotions = await listPromotions(lib, { status }); return { count: promotions.length, promotions }; } catch (e) { return promoErr(e); }
}

export async function changePromotionTool({ db, userId, getToken, deps = {} }, { promotion_id, type, action, user_confirmed }) {
  if (user_confirmed !== true) throw toolError(`This will ${action} a live eBay promotion. Tell the user which one (name and what it does), get a clear yes, then call again with user_confirmed=true.`);
  const lib = { db, userId, token: await getToken(), fetchImpl: deps.fetchImpl || fetch };
  try { return await changePromotion(lib, { id: promotion_id, type, action }); } catch (e) { return promoErr(e); }
}

// ---------- combined shipping ----------
export async function listShippingRulesTool({ db, userId, getToken, deps = {} }) {
  const lib = { db, userId, token: await getToken(), fetchImpl: deps.fetchImpl || fetch };
  try {
    const [rules, groups] = await Promise.all([getShippingRules(lib), shippingGroups(lib)]);
    return { rules, listings_by_shipping_policy: groups.map(({ item_ids, ...g }) => ({ ...g, item_ids: item_ids.slice(0, 50), more_item_ids: Math.max(0, item_ids.length - 50) })) };
  } catch (e) { return promoErr(e); }
}

// Flat connector arguments -> a rule spec.
export function shippingRuleSpec(a = {}) {
  if (a.combine_days !== undefined && !a.kind) return { combineDays: a.combine_days };
  return { kind: a.kind, action: a.action || 'add', id: a.rule_id, name: a.name, amount: a.amount, pct: a.percent_off, ounces: a.ounces, cost: a.shipping_cost, orderAmount: a.min_spend, itemCount: a.min_items };
}

export async function setShippingRuleTool({ db, userId, getToken, deps = {} }, args = {}) {
  const spec = shippingRuleSpec(args);
  let summary;
  try { summary = buildRuleXml(spec).summary; } catch (e) { throw toolError(e.message); }
  if (args.user_confirmed !== true) throw toolError(`Not saved yet. This changes the shipping discounts on the seller's eBay account (every listing that uses this rule):\n${summary}\nShow the user this, get a clear yes, then call again with the same arguments and user_confirmed=true.`);
  const lib = { db, userId, token: await getToken(), fetchImpl: deps.fetchImpl || fetch };
  try { return await saveShippingRule(lib, spec); } catch (e) { return promoErr(e); }
}

export async function applyShippingRulesTool({ db, userId, getToken, deps = {} }, { item_ids, shipping_policy, flat_rule_id, calculated_rule_id, promotional, user_confirmed }) {
  let ids = [...new Set((item_ids || []).map(String))];
  if (!ids.length && shipping_policy) {
    const groups = await shippingGroups({ db, userId });
    const want = String(shipping_policy).toLowerCase();
    const g = groups.find((x) => x.policy_id === String(shipping_policy)) || groups.find((x) => x.name.toLowerCase().includes(want));
    if (!g) throw toolError(`No live listings on a shipping policy matching "${shipping_policy}". Use list_shipping_rules to see the policies.`);
    ids = g.item_ids;
  }
  if (!ids.length) throw toolError('Give item_ids from list_listings, or shipping_policy (a name or id from list_shipping_rules).');
  if (user_confirmed !== true) throw toolError(`This changes the shipping discount on ${ids.length} LIVE eBay listing${ids.length === 1 ? '' : 's'} (25 per call; the answer lists the rest in "remaining"). Tell the user which listings and which rule, get a clear yes, then call again with user_confirmed=true.`);
  const lib = { db, userId, token: await getToken(), fetchImpl: deps.fetchImpl || fetch };
  try { return await applyShippingRules(lib, { itemIds: ids, flatRuleId: flat_rule_id, calcRuleId: calculated_rule_id, promo: promotional }); } catch (e) { return promoErr(e); }
}

// A card's photos. Photo numbers are 1-based in eBay order; photo 1 is the main photo.
export async function editPhotos({ db, userId, settings, getToken, deps = {} }, { id, action, photo_number, order, user_confirmed }) {
  const item = (await must(db.from('snap_items').select('*').eq('user_id', userId).eq('id', String(id || ''))))[0];
  if (!item || item.status === 'discarded') throw toolError('No such card. Use list_cards for ids.');
  const paths = listingPhotoPaths(item);
  const pick = (n) => { const p = paths[Number(n) - 1]; if (!p) throw toolError(`This card has ${paths.length} photo${paths.length === 1 ? '' : 's'}; photo_number must be 1 to ${paths.length}.`); return p; };
  const view = (it) => ({ id: it.id, photos: listingPhotoPaths(it).map((p, i) => ({ photo_number: i + 1, main: i === 0, straightened: !!(it.photo_edits || {})[p] })), photos_not_on_ebay_yet: photosOutOfDate(it) });
  const wrapErr = async (fn) => { try { return await fn(); } catch (e) { if (e.toolError) throw e; throw toolError(e.message); } };
  if (action === 'auto_fix') {
    let cur = item;
    const targets = photo_number ? [pick(photo_number)] : paths.filter((p) => !(item.photo_edits || {})[p]);
    const skipped = [];
    for (const p of targets) {
      const at = listingPhotoPaths(cur).indexOf(p);
      try { cur = await (deps.autoCrop || autoCrop)({ db, userId, item: cur, path: p, settings }); }
      catch (e) { if (e.code === 'BUDGET') throw toolError(e.message); skipped.push({ photo_number: at + 1, reason: e.message }); }
    }
    return { ...view(cur), skipped, note: 'Straightened and cropped so the card fills the photo; the card itself is not retouched and the originals are kept (action undo).' };
  }
  if (action === 'undo') return view(await wrapErr(() => undoEdit({ db, userId, item, path: pick(photo_number) })));
  if (action === 'set_order') {
    const nums = (order || []).map(Number);
    if (!nums.length) throw toolError('order lists photo numbers in the new order, main photo first. Photos left out are removed.');
    return view(await wrapErr(() => setPhotoOrder({ db, userId, item, paths: nums.map(pick) })));
  }
  if (action === 'update_ebay') {
    if (user_confirmed !== true) throw toolError('This replaces the photos on a LIVE eBay listing. Tell the user, get a clear yes, then call again with user_confirmed=true.');
    return view(await wrapErr(async () => pushPhotosToEbay({ db, userId, token: await getToken(), item, ...(deps.call ? { call: deps.call } : {}), ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) })));
  }
  throw toolError('action must be auto_fix, undo, set_order or update_ebay.');
}

// ---------- eBay call limits (read-only) ----------
export async function ebayCallLimits({ getToken, deps = {} }, { new_listings, price_changes, buy2_listings } = {}) {
  const plan = dailyCallPlan({
    ...(new_listings != null ? { newListings: new_listings } : {}),
    ...(price_changes != null ? { priceChanges: price_changes } : {}),
    ...(buy2_listings != null ? { buy2Listings: buy2_listings } : {}),
  });
  let appToken = null; let userToken = null;
  try { appToken = await (deps.getAppToken || getAppToken)(); } catch { /* app limits unavailable */ }
  try { userToken = await getToken(); } catch { /* seller limits unavailable */ }
  const limits = await readRateLimits({ appToken, userToken, fetchImpl: deps.fetchImpl || fetch });
  return { plan, headroom: headroom(limits, plan), limits,
    note: 'limit and remaining are eBay\'s own numbers per call name for the current window; resets_at is when the window starts again. need_per_day is CardDesk\'s estimate for the day described.' };
}
