// netlify/lib/ebay-discounts.js
// The promotion builder: every eBay discount type the Marketing API offers, with dates and targeting.
//   order   "Spend $50, get 10% off" / "Buy 3+, get $5 off the order"     ORDER_DISCOUNT
//   bogo    "Buy 2, get 1 at 50% off"                                     ORDER_DISCOUNT (forEachQuantity)
//   volume  "Buy 2 get 5% off, 3 get 10%, 4+ get 15%"                     VOLUME_DISCOUNT
//   coupon  a code, public (shown on eBay) or private (seller shares it)  CODED_COUPON
//   sale    N% or $ off the price, old price crossed out                  MARKDOWN_SALE (item_price_markdown)
// Targeting: all listings (with up to 100 left out), listings by id (up to 2000), or a rule: a
// category (eBay requires one) with an optional price range, which also picks up new listings.
// Free shipping isn't a discount type in this API; it comes with the shipping-discount rules.
//
// buildPromotion() is pure (spec -> eBay body + a plain summary) so the screen, the AI connector and
// the tests share one set of rules. createPromotion() resolves the target against the seller's synced
// listings and sends it. listPromotions()/changePromotion() cover every promotion on the account,
// including ones made in Seller Hub.
import { ebayError, needsReconnect } from './ebay-promote.js';

const MARKETING = 'https://api.ebay.com/sell/marketing/v1';
export const CATEGORIES = { ccg: { id: '183454', label: 'Trading card games (Pokémon, Magic, Yu-Gi-Oh!, …)' }, sports: { id: '261328', label: 'Sports cards' } };
// eBay's allowed values (Marketing API DiscountSpecification / DiscountBenefit).
export const MIN_AMOUNTS = [5, 10, 15, 20, 25, 30, 35, 40, 45, 49, 50, 55, 59, 60, 65, 69, 70, 75, 79, 80, 85, 89, 90, 95, 99, 100, 110, 120, 125, 149, 150, 175, 199, 200, 249, 250, 299, 300, 350, 399, 400, 450, 499, 500];
export const AMOUNTS_OFF = [5, 6, 7, 8, 9, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100, 110, 120, 125, 150, 200, 250];
export const QUANTITIES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 25, 50, 75, 100];
export const KINDS = ['order', 'bogo', 'volume', 'coupon', 'sale'];
export const TYPE_LABEL = { ORDER_DISCOUNT: 'Order discount', VOLUME_DISCOUNT: 'Volume pricing', CODED_COUPON: 'Coupon', MARKDOWN_SALE: 'Sale' };
const MAX_LISTINGS = 2000, MAX_EXCLUDE = 100;

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
async function must(p) { const { data, error } = await p; if (error) throw new Error(error.message); return data; }
const usd = (v) => ({ value: String(v), currency: 'USD' });
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const money = (n) => `$${Number(n) % 1 ? Number(n).toFixed(2) : Number(n)}`;
const headers = (token) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' });
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const pathId = (id) => (String(id).includes('@') ? String(id) : `${id}@EBAY_US`);
const bigPhoto = (url) => (url ? String(url).replace(/\/s-l\d+\./, '/s-l1600.').replace(/^http:/, 'https:') : null);

function pick(list, v, what) {
  const n = Number(v);
  if (!list.includes(n)) throw fail(`${what} must be one of eBay's amounts: ${list.slice(0, 12).join(', ')}${list.length > 12 ? ', …' : ''}.`);
  return n;
}
function pctOf(v, what, max = 80) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 5 || n > max) throw fail(`${what} must be a whole percent from 5% to ${max}%.`);
  return n;
}
// { pct } or { amount } -> eBay benefit field for an order, an item, or a markdown.
function benefit(off, scope) {
  if (off?.pct != null && off.pct !== '') {
    const pct = pctOf(off.pct, 'The discount');
    return { field: scope === 'order' ? { percentageOffOrder: String(pct) } : { percentageOffItem: String(pct) }, text: `${pct}% off` };
  }
  if (off?.amount != null && off.amount !== '') {
    const amt = scope === 'sale' ? Number(off.amount) : pick(AMOUNTS_OFF, off.amount, 'The amount off');
    if (scope === 'sale' && !(Number.isInteger(amt) && amt >= 5 && amt <= 100)) throw fail('A sale can take a whole $5 to $100 off.');
    return { field: scope === 'order' ? { amountOffOrder: usd(amt) } : { amountOffItem: usd(amt) }, text: `${money(amt)} off` };
  }
  throw fail('Give the discount as a percent or a dollar amount.');
}
// { amount } (spend at least) or { quantity } (buy at least).
function threshold(min) {
  if (min?.amount != null && min.amount !== '') { const a = pick(MIN_AMOUNTS, min.amount, 'The minimum spend'); return { spec: { minAmount: usd(a) }, text: `when they spend ${money(a)}+` }; }
  const q = pick(QUANTITIES, min?.quantity ?? 1, 'The minimum number of items');
  return { spec: { minQuantity: q }, text: q > 1 ? `when they buy ${q}+ items` : '' };
}

function dates(spec, now) {
  const start = spec.startsAt ? Date.parse(spec.startsAt) : now + 2 * 60_000;
  const end = Date.parse(spec.endsAt);
  if (!Number.isFinite(start)) throw fail('The start date isn\'t a date.');
  if (!Number.isFinite(end)) throw fail('Choose when the promotion ends.');
  const s = Math.max(start, now + 60_000);   // a start in the past means "now"
  if (end <= s + 3600_000) throw fail('The promotion has to run for at least an hour.');
  if (spec.kind === 'sale' && end < s + 86_400_000) throw fail('eBay runs a sale for at least 24 hours.');
  if (spec.kind === 'sale' && end > s + 45 * 86_400_000) throw fail('eBay runs a sale for at most 45 days.');
  if (end > now + 366 * 86_400_000) throw fail('End it within a year.');
  return { startDate: iso(s), endDate: iso(end) };
}

// target: { type: 'all' | 'listings' | 'rule', itemIds, category, minPrice, maxPrice, exclude }
// (after resolveTarget: itemIds are checked live listings, exclude are ids).
function criterion(t) {
  const exclude = [...new Set((t.exclude || []).map(String))];
  if (exclude.length > MAX_EXCLUDE) throw fail(`eBay can leave out at most ${MAX_EXCLUDE} listings. Use a price range instead (for example, up to $20).`);
  const ex = exclude.length ? { excludeListingIds: exclude } : {};
  if (t.type === 'all') return { c: { inventoryCriterionType: 'INVENTORY_ANY', ruleCriteria: { ...ex } }, text: `all your listings${exclude.length ? ` except ${plural(exclude.length, 'listing')}` : ''}` };
  if (t.type === 'listings') {
    const ids = [...new Set((t.itemIds || []).map(String))].filter((id) => !exclude.includes(id));
    if (!ids.length) throw fail('Choose at least one listing.');
    if (ids.length > MAX_LISTINGS) throw fail(`A promotion can list up to ${MAX_LISTINGS} listings. Use all listings or a price range instead.`);
    return { c: { inventoryCriterionType: 'INVENTORY_BY_VALUE', listingIds: ids }, text: plural(ids.length, 'listing'), ids };
  }
  if (t.type === 'rule') {
    const cat = CATEGORIES[t.category || 'ccg'];
    if (!cat) throw fail('Choose trading card games or sports cards.');
    const min = t.minPrice === '' || t.minPrice == null ? null : Number(t.minPrice);
    const max = t.maxPrice === '' || t.maxPrice == null ? null : Number(t.maxPrice);
    if ((min != null && !(min >= 0)) || (max != null && !(max > 0)) || (min != null && max != null && max <= min)) throw fail('The price range doesn\'t add up.');
    const rule = { categoryIds: [cat.id], categoryScope: 'MARKETPLACE', ...(min != null ? { minPrice: usd(min) } : {}), ...(max != null ? { maxPrice: usd(max) } : {}) };
    const range = min != null && max != null ? ` priced ${money(min)}–${money(max)}` : min != null ? ` priced ${money(min)}+` : max != null ? ` priced up to ${money(max)}` : '';
    return { c: { inventoryCriterionType: 'INVENTORY_BY_RULE', ruleCriteria: { selectionRules: [rule], ...ex } }, text: `your ${cat.label.split(' (')[0].toLowerCase()} listings${range}${exclude.length ? ` except ${plural(exclude.length, 'listing')}` : ''} (new ones join automatically)` };
  }
  throw fail('Choose which listings: all, chosen listings, or a category and price range.');
}

const clean = (s, n) => String(s || '').replace(/[<>]/g, '').trim().slice(0, n);

// spec -> { path, body, summary }. `image` is a photo URL eBay shows on the offer (required for most types).
export function buildPromotion(spec, { now = Date.now(), image = null } = {}) {
  if (!spec || !KINDS.includes(spec.kind)) throw fail(`Choose a promotion type: ${KINDS.join(', ')}.`);
  const when = dates(spec, now);
  const { c, text: whoText } = criterion(spec.target || {});
  let rules, typ, deal, extra = {};
  if (spec.kind === 'order') {
    const th = threshold(spec.min); const b = benefit(spec.off, 'order');
    rules = [{ discountSpecification: th.spec, discountBenefit: b.field }];
    typ = 'ORDER_DISCOUNT'; deal = `${b.text} the order ${th.text}`.trim();
  } else if (spec.kind === 'bogo') {
    const buy = pick(QUANTITIES.filter((q) => q <= 20), spec.buy, 'Buy');
    const get = Number(spec.get);
    if (!Number.isInteger(get) || get < 1 || get > 10) throw fail('Get must be 1 to 10 items.');
    const pct = pctOf(spec.pct ?? 100, 'The discount on the extra items', 100);
    rules = [{ discountSpecification: { forEachQuantity: buy, numberOfDiscountedItems: get }, discountBenefit: { percentageOffItem: String(pct) } }];
    typ = 'ORDER_DISCOUNT'; deal = `buy ${buy}, get ${get} ${pct === 100 ? 'free' : `at ${pct}% off`}`;
  } else if (spec.kind === 'volume') {
    const tiers = (spec.tiers || []).map((t) => ({ qty: Number(t.qty), pct: Number(t.pct) })).filter((t) => t.qty > 1).sort((a, b) => a.qty - b.qty);
    if (!tiers.length || tiers.length > 3) throw fail('Volume pricing has 1 to 3 steps, for 2, 3 and 4+ items.');
    tiers.forEach((t, i) => { if (t.qty !== i + 2) throw fail('Volume pricing steps are for 2, 3 and 4+ items, in order.'); pctOf(t.pct, `The discount for ${t.qty} items`); if (i && t.pct <= tiers[i - 1].pct) throw fail('Each step needs a bigger discount than the one before.'); });
    rules = [{ qty: 1, pct: 0 }, ...tiers].map((t) => ({ ruleOrder: t.qty, discountSpecification: { minQuantity: t.qty }, discountBenefit: { percentageOffOrder: String(t.pct) } }));
    typ = 'VOLUME_DISCOUNT'; deal = tiers.map((t, i) => `buy ${t.qty}${i === tiers.length - 1 ? '+' : ''} get ${t.pct}% off`).join(', ');
    extra.applyDiscountToSingleItemOnly = false;
  } else if (spec.kind === 'coupon') {
    const code = String(spec.code || '').trim().toUpperCase();
    if (!/^[A-Z0-9-]{8,15}$/.test(code) || (code.match(/-/g) || []).length > 2) throw fail('A coupon code is 8 to 15 letters or numbers (up to two dashes), and it has to be unique on eBay.');
    const th = threshold(spec.min); const b = benefit(spec.off, 'order');
    const cap = spec.maxDiscount == null || spec.maxDiscount === '' ? null : Number(spec.maxDiscount);
    if (cap != null && !(Number.isInteger(cap) && cap >= 1 && cap <= 1000)) throw fail('The most a buyer can save is a whole $1 to $1,000.');
    const budget = Number(spec.budget ?? 500);
    if (!(Number.isInteger(budget) && budget >= 100 && budget <= 1_000_000)) throw fail('The coupon budget (total discount across all buyers) is a whole $100 or more.');
    const per = spec.perBuyer == null || spec.perBuyer === '' ? null : Number(spec.perBuyer);
    if (per != null && !(Number.isInteger(per) && per >= 1 && per <= 10)) throw fail('Uses per buyer is 1 to 10.');
    rules = [{ discountSpecification: th.spec, discountBenefit: b.field, ...(cap != null ? { maxDiscountAmount: usd(cap) } : {}) }];
    typ = 'CODED_COUPON';
    extra = { budget: usd(budget), couponConfiguration: { couponCode: code, couponType: spec.public === false ? 'PRIVATE_SINGLE_SELLER_COUPON' : 'PUBLIC_SINGLE_SELLER_COUPON', ...(per != null ? { maxCouponRedemptionPerUser: per } : {}) } };
    deal = `code ${code}: ${b.text} ${th.text}`.trim() + `${cap != null ? `, up to ${money(cap)} per order` : ''}; ${spec.public === false ? 'private (you share the code)' : 'shown on your listings'}; stops after ${money(budget)} in discounts${per != null ? `, ${per} use${per === 1 ? '' : 's'} per buyer` : ''}`;
  } else {
    const b = benefit(spec.off, 'sale');
    typ = 'MARKDOWN_SALE'; deal = `${b.text} the price (old price crossed out)`;
    if (spec.target?.type === 'all') throw fail('A sale needs chosen listings or a category and price range.');
    rules = null;
    extra = { selectedInventoryDiscounts: [{ discountBenefit: b.field, inventoryCriterion: c }], applyFreeShipping: false, autoSelectFutureInventory: false, blockPriceIncreaseInItemRevision: false };
  }
  const defaultName = `CardDesk ${TYPE_LABEL[typ].toLowerCase()} ${when.startDate.slice(0, 10)}`;
  const body = {
    name: clean(spec.name, 90) || defaultName,
    description: clean(spec.tagline, 50) || clean(deal.replace(/^code [^:]+: /, ''), 50),
    marketplaceId: 'EBAY_US', promotionStatus: 'SCHEDULED', ...when,
    ...(typ !== 'MARKDOWN_SALE' ? { promotionType: typ, discountRules: rules, inventoryCriterion: c } : {}),
    ...extra,
  };
  if (typ !== 'VOLUME_DISCOUNT') {
    if (!image) throw fail('eBay needs a photo for the offer, and none of these listings has one synced yet. Sync your listings and try again.');
    body.promotionImageUrl = bigPhoto(image);
  }
  const summary = `${TYPE_LABEL[typ]}: ${deal}. On ${whoText}. Runs ${new Date(when.startDate).toUTCString().slice(5, 22)} to ${new Date(when.endDate).toUTCString().slice(5, 22)} UTC.`;
  return { path: typ === 'MARKDOWN_SALE' ? 'item_price_markdown' : 'item_promotion', type: typ, body, summary };
}

// Checks chosen listings against the seller's live listings and turns "leave out over $X" into ids.
export async function resolveTarget(db, userId, target = {}) {
  const t = { ...target };
  const live = await must(db.from('ebay_listings').select('item_id, price, image_url, listing_type').eq('user_id', userId).eq('status', 'Active'));
  const byId = new Map(live.map((l) => [String(l.item_id), l]));
  const refused = [];
  if (t.type === 'listings') {
    const ids = [...new Set((t.itemIds || []).map(String))];
    t.itemIds = ids.filter((id) => byId.has(id));
    for (const id of ids) if (!byId.has(id)) refused.push({ item_id: id, error: 'not one of your live eBay listings' });
  }
  const exclude = new Set((t.exclude || []).map(String));
  if (t.excludeOver != null && t.excludeOver !== '') {
    const over = Number(t.excludeOver);
    if (!(over > 0)) throw fail('"Leave out cards over" needs a price.');
    for (const l of live) if (Number(l.price) > over) exclude.add(String(l.item_id));
  }
  t.exclude = [...exclude];
  const pool = t.type === 'listings' ? t.itemIds.map((id) => byId.get(id)) : live.filter((l) => !exclude.has(String(l.item_id)));
  const image = pool.find((l) => l?.image_url)?.image_url || live.find((l) => l.image_url)?.image_url || null;
  return { target: t, refused, image, live: live.length };
}

function friendly(e) {
  const eb = e.ebay;
  if (!eb) return e.message;
  if (needsReconnect(eb)) return 'This needs one more eBay permission: reconnect eBay in Listings & Prices → eBay account, then try again.';
  if (/38204|ebay store|not eligible for (promotions|discounts)|subscription/i.test(eb.message)) return 'eBay only lets sellers with an eBay Store run this kind of promotion.';
  if (/coupon ?code.*(exist|unique|already)/i.test(eb.message)) return 'That coupon code is already taken on eBay. Try another.';
  if (eb.status >= 500) return 'eBay had a problem and may or may not have made the promotion. Check the list in a minute before trying again.';
  return `eBay refused: ${eb.message}`;
}

export async function createPromotion({ db, userId, token, fetchImpl = fetch, now = Date.now() }, spec) {
  const r = await resolveTarget(db, userId, spec?.target);
  const built = buildPromotion({ ...spec, target: r.target }, { now, image: r.image });
  let id;
  try {
    const res = await fetchImpl(`${MARKETING}/${built.path}`, { method: 'POST', headers: headers(token), body: JSON.stringify(built.body) });
    if (res.status !== 201 && !res.ok) throw Object.assign(new Error('promotion'), { ebay: await ebayError(res) });
    id = (res.headers.get('location') || '').split('/').pop().replace(/@.*$/, '');
    if (!id) throw Object.assign(new Error('promotion'), { ebay: { status: res.status, message: 'eBay did not return the new promotion' } });
  } catch (e) { throw fail(friendly(e), e.ebay?.status >= 500 ? 502 : 400); }
  await must(db.from('ebay_discounts').insert({ user_id: userId, promotion_id: id, type: built.type, name: built.body.name, summary: built.summary, starts_at: built.body.startDate, ends_at: built.body.endDate, body: built.body }));
  // A sale on chosen listings shows on their rows and can be ended from the sale list, like the quick sale.
  if (built.type === 'MARKDOWN_SALE' && r.target.type === 'listings') {
    const ids = built.body.selectedInventoryDiscounts[0].inventoryCriterion.listingIds;
    const pct = Number(built.body.selectedInventoryDiscounts[0].discountBenefit.percentageOffItem) || null;
    if (pct) {
      await must(db.from('ebay_sales').insert({ user_id: userId, promotion_id: id, name: built.body.name, pct, item_ids: ids, starts_at: built.body.startDate, ends_at: built.body.endDate, body: built.body }));
      for (let i = 0; i < ids.length; i += 300) await must(db.from('ebay_listings').update({ sale_id: id, sale_pct: pct, sale_ends_at: built.body.endDate }).eq('user_id', userId).in('item_id', ids.slice(i, i + 300)));
    }
  }
  return { created: true, id, type: built.type, summary: built.summary, starts_at: built.body.startDate, ends_at: built.body.endDate, refused: r.refused };
}

// Every promotion on the account (made here or in Seller Hub), newest first.
export async function listPromotions({ db, userId, token, fetchImpl = fetch }, { status } = {}) {
  const out = [];
  let url = `${MARKETING}/promotion?marketplace_id=EBAY_US&limit=200${status ? `&promotion_status=${encodeURIComponent(status)}` : ''}`;
  for (let page = 0; url && page < 10; page++) {
    const res = await fetchImpl(url, { headers: headers(token) });
    if (res.status === 204) break;
    if (!res.ok) throw fail(friendly({ ebay: await ebayError(res) }), 502);
    const j = await res.json().catch(() => ({}));
    out.push(...(j.promotions || []));
    url = j.next || null;
  }
  const mine = await must(db.from('ebay_discounts').select('promotion_id, summary').eq('user_id', userId));
  const made = new Map(mine.map((m) => [String(m.promotion_id), m]));
  return out.map((p) => {
    const id = String(p.promotionId || '').replace(/@.*$/, '');
    return {
      id, name: p.name || null, type: p.promotionType, type_label: TYPE_LABEL[p.promotionType] || p.promotionType, status: p.promotionStatus,
      starts_at: p.startDate || null, ends_at: p.endDate || null, coupon_code: p.couponCode || null, tagline: p.description || null,
      made_in_carddesk: made.has(id), summary: made.get(id)?.summary || null,
    };
  }).sort((a, b) => String(b.starts_at).localeCompare(String(a.starts_at)));
}

const OUTPUT_FIELDS = ['promotionId', 'promotionHref'];   // read-only; everything else is sent back as is
// action: pause | resume | end | delete. type is the promotion's eBay type (from listPromotions).
export async function changePromotion({ db, userId, token, fetchImpl = fetch, now = Date.now() }, { id, type, action }) {
  const pid = encodeURIComponent(pathId(String(id || '').replace(/@.*$/, '')));
  const markdown = type === 'MARKDOWN_SALE';
  const path = markdown ? 'item_price_markdown' : 'item_promotion';
  const call = async (url, opts = {}) => {
    const res = await fetchImpl(url, { headers: headers(token), ...opts });
    if (!res.ok) throw Object.assign(new Error(action), { ebay: await ebayError(res) });
    return res;
  };
  try {
    if (action === 'pause' || action === 'resume') {
      if (markdown) throw fail('eBay doesn\'t pause sales. End it instead.');
      await call(`${MARKETING}/promotion/${pid}/${action}`, { method: 'POST' });
      return { ok: true, status: action === 'pause' ? 'PAUSED' : 'RUNNING' };
    }
    if (action === 'delete') {
      await call(`${MARKETING}/${path}/${pid}`, { method: 'DELETE' });
      await db.from('ebay_listings').update({ sale_id: null, sale_pct: null, sale_ends_at: null }).eq('user_id', userId).eq('sale_id', String(id));
      return { ok: true, status: 'DELETED' };
    }
    if (action === 'end') {
      const cur = await (await call(`${MARKETING}/${path}/${pid}`)).json();
      if (cur.promotionStatus === 'ENDED') return { ok: true, status: 'ENDED', note: 'already over' };
      if (cur.promotionStatus === 'DRAFT' || cur.promotionStatus === 'SCHEDULED') {
        await call(`${MARKETING}/${path}/${pid}`, { method: 'DELETE' });
        await db.from('ebay_listings').update({ sale_id: null, sale_pct: null, sale_ends_at: null }).eq('user_id', userId).eq('sale_id', String(id));
        return { ok: true, status: 'DELETED', note: 'it hadn\'t started, so it was cancelled' };
      }
      const floor = markdown ? Date.parse(cur.startDate) + 24 * 3600_000 + 60_000 : 0;
      const end = Math.max(now + 5 * 60_000, floor);
      if (end >= Date.parse(cur.endDate)) return { ok: false, status: cur.promotionStatus, note: 'eBay keeps a sale for at least 24 hours; it already ends then' };
      const body = { ...cur, endDate: iso(end), promotionStatus: 'SCHEDULED' };
      for (const k of OUTPUT_FIELDS) delete body[k];
      await call(`${MARKETING}/${path}/${pid}`, { method: 'PUT', body: JSON.stringify(body) });
      await db.from('ebay_listings').update({ sale_ends_at: body.endDate }).eq('user_id', userId).eq('sale_id', String(id));
      await db.from('ebay_sales').update({ ends_at: body.endDate, ended_early_at: new Date(now).toISOString() }).eq('user_id', userId).eq('promotion_id', String(id));
      return { ok: true, status: cur.promotionStatus, ends_at: body.endDate, note: floor > now + 6 * 60_000 ? 'eBay keeps a sale for at least 24 hours from its start, so it ends then' : undefined };
    }
    throw fail('action must be pause, resume, end or delete.');
  } catch (e) {
    if (e.status) throw e;
    throw fail(friendly(e), e.ebay?.status >= 500 ? 502 : 400);
  }
}
