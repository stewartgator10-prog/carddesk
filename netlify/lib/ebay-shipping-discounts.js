// Combined shipping: eBay's shipping-discount rules (Trading API) and which listings use them.
//   - Each-extra-item rules for flat-rate shipping: each extra card ships for $X ($0 = free), $X off, or N% off.
//   - Calculated shipping: weigh the order as one package (buyer pays shipping once), or take weight off each extra item.
//   - One promotional rule: shipping costs $X (or is free) when the buyer spends $Y, or buys N items, or a cap per order.
//   - How many days a buyer has to combine purchases into one payment.
// Rules live on the eBay account (Get/SetShippingDiscountProfiles). A listing uses a rule when its
// ShippingDiscountProfileID (and PromotionalShippingDiscount) are set; we set them with ReviseFixedPriceItem
// and read the listing back, because eBay may keep the shipping policy's own setting instead.
// Pure builders are exported for tests and for the screen's choices.
import { xml as parser } from './ebay-seller.js';

const TRADING_URL = 'https://api.ebay.com/ws/api.dll';
const COMPAT = '1311';
export const MAX_APPLY = 25;          // listings per request (2-3 eBay calls each)
export const COMBINE_DAYS = [0, 3, 5, 7, 14, 30];

export const RULE_KINDS = {
  each_extra_ships_for: { group: 'flat', name: 'EachAdditionalAmount', label: 'Each extra card ships for $X ($0 = free)' },
  each_extra_off: { group: 'flat', name: 'EachAdditionalAmountOff', label: '$X off shipping for each extra card' },
  each_extra_pct_off: { group: 'flat', name: 'EachAdditionalPercentOff', label: 'N% off shipping for each extra card' },
  combine_weight: { group: 'calculated', name: 'CombinedItemWeight', label: 'Weigh the order as one package (buyer pays shipping once)' },
  weight_off: { group: 'calculated', name: 'WeightOff', label: 'Take N oz off the weight of each extra card' },
  promo_spend: { group: 'promo', name: 'ShippingCostXForAmountY', label: 'Shipping is $X (or free) when the buyer spends $Y' },
  promo_items: { group: 'promo', name: 'ShippingCostXForItemCountN', label: 'Shipping is $X (or free) when the buyer buys N+ cards' },
  promo_cap: { group: 'promo', name: 'MaximumShippingCostPerOrder', label: 'Shipping never costs more than $X per order' },
};
const KIND_BY_NAME = Object.fromEntries(Object.entries(RULE_KINDS).map(([k, v]) => [v.name, k]));

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const esc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const arr = (v) => (v == null || v === '' ? [] : Array.isArray(v) ? v : [v]);
const val = (v) => (v == null ? null : typeof v === 'object' ? v['#text'] ?? null : v);
const num = (v) => { const x = val(v); return x == null || x === '' ? null : Number(x); };
const usd = (n) => `$${Number(n).toFixed(2).replace(/\.00$/, '')}`;
const money = (tagName, n) => `<${tagName} currencyID="USD">${Number(n).toFixed(2)}</${tagName}>`;

function amount(v, what, { min = 0, max = 1000 } = {}) {
  const n = Math.round(Number(v) * 100) / 100;
  if (v === '' || v == null || !Number.isFinite(n) || n < min || n > max) throw bad(`${what} must be ${usd(min)} to ${usd(max)}.`);
  return n;
}
function whole(v, what, min, max) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${what} must be a whole number from ${min} to ${max}.`);
  return n;
}

// ---------- describing rules ----------
export function describeRule(r) {
  switch (r.kind) {
    case 'each_extra_ships_for': return r.amount === 0 ? 'Each extra card ships free' : `Each extra card ships for ${usd(r.amount)}`;
    case 'each_extra_off': return `${usd(r.amount)} off shipping for each extra card`;
    case 'each_extra_pct_off': return `${r.pct}% off shipping for each extra card`;
    case 'combine_weight': return 'Weighed as one package (buyer pays shipping once)';
    case 'weight_off': return `${r.ounces} oz off the weight of each extra card`;
    case 'promo_spend': return `${r.cost === 0 ? 'Free shipping' : `Shipping ${usd(r.cost)}`} when the buyer spends ${usd(r.orderAmount)}+`;
    case 'promo_items': return `${r.cost === 0 ? 'Free shipping' : `Shipping ${usd(r.cost)}`} when the buyer buys ${r.itemCount}+ cards`;
    case 'promo_cap': return `Shipping never more than ${usd(r.cost)} per order`;
    default: return 'Shipping discount';
  }
}

function parseProfile(p, containerName, group) {
  const kind = KIND_BY_NAME[
    p.EachAdditionalAmount != null ? 'EachAdditionalAmount'
      : p.EachAdditionalAmountOff != null ? 'EachAdditionalAmountOff'
        : p.EachAdditionalPercentOff != null ? 'EachAdditionalPercentOff'
          : p.WeightOff != null ? 'WeightOff' : containerName] || (group === 'calculated' ? 'combine_weight' : null);
  const r = { id: String(val(p.DiscountProfileID) ?? ''), name: val(p.DiscountProfileName) || '', group, kind };
  if (kind === 'each_extra_ships_for') r.amount = num(p.EachAdditionalAmount);
  if (kind === 'each_extra_off') r.amount = num(p.EachAdditionalAmountOff);
  if (kind === 'each_extra_pct_off') r.pct = Math.round(num(p.EachAdditionalPercentOff) * 100);
  if (kind === 'weight_off') {
    const w = p.WeightOff; const unit = (w?.['@_unit'] || 'oz').toLowerCase();
    r.ounces = Math.round((num(w) || 0) * (unit.startsWith('lb') ? 16 : 1) * 10) / 10;
  }
  r.summary = describeRule(r);
  return r;
}

// GetShippingDiscountProfilesResponse -> plain rules.
export function parseRules(resp = {}) {
  const groups = { flat: [], calculated: [] };
  for (const [tagName, group] of [['FlatShippingDiscount', 'flat'], ['CalculatedShippingDiscount', 'calculated']]) {
    for (const c of arr(resp[tagName])) for (const p of arr(c.DiscountProfile)) groups[group].push(parseProfile(p, val(c.DiscountName), group));
  }
  const d = resp.PromotionalShippingDiscountDetails;
  let promo = null;
  if (d && val(d.DiscountName)) {
    promo = { group: 'promo', kind: KIND_BY_NAME[val(d.DiscountName)] || 'promo_cap', cost: num(d.ShippingCost) ?? 0, orderAmount: num(d.OrderAmount), itemCount: num(d.ItemCount) };
    promo.summary = describeRule(promo);
  }
  const dur = String(val(resp.CombinedDuration) || '');
  return {
    combine_days: /^Days_\d+$/.test(dur) ? Number(dur.slice(5)) : 0,
    flat: groups.flat.filter((r) => r.id),
    calculated: groups.calculated.filter((r) => r.id),
    promo,
  };
}

// ---------- building SetShippingDiscountProfiles ----------
// spec: { kind, action: add|update|delete, id?, name?, amount?, pct?, ounces?, cost?, orderAmount?, itemCount? }
// or    { combineDays }
// keepDays: the account's current combining window. eBay refuses every rule change that
// leaves out CombinedDuration (error 10009), so it's sent back unchanged with each one.
const duration = (d) => (d ? `Days_${d}` : 'Ineligible');
export function buildRuleXml(spec = {}, { keepDays = 0 } = {}) {
  if (spec.combineDays !== undefined) {
    const d = Number(spec.combineDays);
    if (!COMBINE_DAYS.includes(d)) throw bad(`Days to combine must be one of ${COMBINE_DAYS.join(', ')} (0 = buyers can't combine).`);
    return { xml: `<CurrencyID>USD</CurrencyID><CombinedDuration>${duration(d)}</CombinedDuration><ModifyActionCode>Update</ModifyActionCode>`,
      summary: d ? `Buyers have ${d} days to combine purchases into one payment.` : 'Buyers can\'t combine purchases.' };
  }
  const k = RULE_KINDS[spec.kind];
  if (!k) throw bad(`Choose a rule: ${Object.keys(RULE_KINDS).join(', ')}.`);
  const action = { add: 'Add', update: 'Update', delete: 'Delete' }[spec.action || 'add'];
  if (!action) throw bad('action must be add, update or delete.');
  const keep = COMBINE_DAYS.includes(Number(keepDays)) ? Number(keepDays) : 0;
  const head = `<CurrencyID>USD</CurrencyID><CombinedDuration>${duration(keep)}</CombinedDuration><ModifyActionCode>${action}</ModifyActionCode>`;

  if (k.group === 'promo') {
    if (action === 'Delete') return { xml: `${head}<PromotionalShippingDiscountDetails><DiscountName>${k.name}</DiscountName></PromotionalShippingDiscountDetails>`, summary: 'Remove the promotional shipping rule.' };
    const r = { kind: spec.kind, cost: amount(spec.cost ?? 0, 'The shipping cost', { max: 500 }) };
    let extra = '';
    if (spec.kind === 'promo_spend') { r.orderAmount = amount(spec.orderAmount, 'The spend', { min: 1, max: 10000 }); extra = money('OrderAmount', r.orderAmount); }
    if (spec.kind === 'promo_items') { r.itemCount = whole(spec.itemCount, 'The number of cards', 2, 100); extra = `<ItemCount>${r.itemCount}</ItemCount>`; }
    if (spec.kind === 'promo_cap' && r.cost <= 0) throw bad('The most a buyer pays for shipping must be more than $0.');
    return { xml: `${head}<PromotionalShippingDiscountDetails><DiscountName>${k.name}</DiscountName>${money('ShippingCost', r.cost)}${extra}</PromotionalShippingDiscountDetails>`, summary: describeRule(r), rule: r };
  }

  const container = k.group === 'flat' ? 'FlatShippingDiscount' : 'CalculatedShippingDiscount';
  if (action !== 'Add' && !spec.id) throw bad('Which rule? Pass its id from the list.');
  const idXml = spec.id ? `<DiscountProfileID>${esc(spec.id)}</DiscountProfileID>` : '';
  if (action === 'Delete') return { xml: `${head}<${container}><DiscountName>${k.name}</DiscountName><DiscountProfile>${idXml}</DiscountProfile></${container}>`, summary: 'Delete this shipping rule. Listings using it go back to full shipping on each card.' };
  const r = { kind: spec.kind };
  let field = '';
  if (spec.kind === 'each_extra_ships_for') { r.amount = amount(spec.amount ?? 0, 'The cost for each extra card', { max: 100 }); field = money('EachAdditionalAmount', r.amount); }
  if (spec.kind === 'each_extra_off') { r.amount = amount(spec.amount, 'The amount off', { min: 0.01, max: 100 }); field = money('EachAdditionalAmountOff', r.amount); }
  if (spec.kind === 'each_extra_pct_off') { r.pct = whole(spec.pct, 'The % off', 1, 100); field = `<EachAdditionalPercentOff>${(r.pct / 100).toFixed(2)}</EachAdditionalPercentOff>`; }
  if (spec.kind === 'weight_off') { r.ounces = whole(spec.ounces, 'The ounces off', 1, 160); field = `<WeightOff unit="oz" measurementSystem="English">${r.ounces}</WeightOff>`; }
  const name = String(spec.name || describeRule(r)).trim().slice(0, 50);
  return {
    xml: `${head}<${container}><DiscountName>${k.name}</DiscountName><DiscountProfile>${idXml}<DiscountProfileName>${esc(name)}</DiscountProfileName>${field}</DiscountProfile></${container}>`,
    summary: describeRule(r), rule: r,
  };
}

// ---------- eBay calls ----------
async function trading({ token, fetchImpl = fetch }, callName, inner) {
  const body = `<?xml version="1.0" encoding="utf-8"?><${callName}Request xmlns="urn:ebay:apis:eBLBaseComponents"><ErrorLanguage>en_US</ErrorLanguage><WarningLevel>High</WarningLevel>${inner}</${callName}Request>`;
  const res = await fetchImpl(TRADING_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml', 'X-EBAY-API-CALL-NAME': callName, 'X-EBAY-API-SITEID': '0', 'X-EBAY-API-COMPATIBILITY-LEVEL': COMPAT, 'X-EBAY-API-IAF-TOKEN': token },
    body,
  });
  const text = await res.text();
  const parsed = parser.parse(text)?.[`${callName}Response`];
  if (!parsed) {
    console.error('ebay trading', callName, res.status, text.slice(0, 500));
    throw Object.assign(new Error(`eBay had a problem (${res.status}). Try again in a minute.`), { status: 502 });
  }
  if (parsed.Ack === 'Failure') {
    const errs = arr(parsed.Errors).filter((e) => e.SeverityCode !== 'Warning');
    const codes = [...new Set(errs.map((e) => String(val(e.ErrorCode) ?? '')).filter(Boolean))];
    const msg = [...new Set(errs.map((e) => val(e.LongMessage) || val(e.ShortMessage)))].filter(Boolean).join(' ');
    // The request holds no token (that's a header), so it's safe to log for diagnosis.
    console.error('ebay trading refused', callName, JSON.stringify({ codes, msg, request: inner.slice(0, 1500) }));
    const auth = codes.some((c) => ['931', '932', '21916984', '21917053'].includes(c));
    const why = `eBay refused: ${msg || 'no reason given'}${codes.length ? ` (eBay error ${codes.join(', ')})` : ''}`;
    throw Object.assign(new Error(auth ? 'Reconnect your eBay account in Listings & Prices → eBay account, then try again.' : why), { status: auth ? 409 : 502, ebay: { message: msg, codes } });
  }
  return parsed;
}

export async function getShippingRules(lib) {
  return parseRules(await trading(lib, 'GetShippingDiscountProfiles', ''));
}

export async function saveShippingRule(lib, spec) {
  buildRuleXml(spec);   // check the numbers before calling eBay
  const keepDays = spec.combineDays !== undefined ? undefined : (await getShippingRules(lib)).combine_days;
  const built = buildRuleXml(spec, { keepDays });
  await trading(lib, 'SetShippingDiscountProfiles', built.xml);
  return { saved: true, summary: built.summary, rules: await getShippingRules(lib) };
}

// ---------- which listings use which rule ----------
const domesticType = (t) => (/^Calculated/.test(t || '') ? 'calculated' : /^(Flat|Free)/.test(t || '') ? 'flat' : null);
const policyOf = (raw) => raw?.SellerProfiles?.SellerShippingProfile || null;
const policyName = (p) => (p ? String(p.ShippingProfileName || '').replace(/\s*\(\d+\)\s*$/, '') || `Policy ${p.ShippingProfileID}` : null);

// Live listings grouped by shipping policy, with what each listing uses now (as last checked).
export async function shippingGroups({ db, userId }) {
  const { data, error } = await db.from('ebay_listings')
    .select('item_id, title, price, raw, ship_discount_id, ship_promo, ship_checked_at')
    .eq('user_id', userId).eq('status', 'Active');
  if (error) throw error;
  const groups = new Map();
  for (const l of data || []) {
    const p = policyOf(l.raw);
    const type = domesticType(l.raw?.ShippingDetails?.ShippingType);
    const key = p ? `policy:${p.ShippingProfileID}` : `none:${type || 'other'}`;
    if (!groups.has(key)) groups.set(key, { key, policy_id: p ? String(p.ShippingProfileID) : null, name: policyName(p) || 'No shipping policy', shipping: type, count: 0, min_price: null, max_price: null, item_ids: [], using: {}, promo_on: 0, rule_on: 0, checked: 0 });
    const g = groups.get(key);
    g.count += 1; g.item_ids.push(String(l.item_id));
    const price = Number(l.price);
    if (Number.isFinite(price)) { g.min_price = g.min_price == null ? price : Math.min(g.min_price, price); g.max_price = g.max_price == null ? price : Math.max(g.max_price, price); }
    if (l.ship_checked_at) { g.checked += 1; if (l.ship_promo) g.promo_on += 1; if (l.ship_discount_id) g.rule_on += 1; }
    const u = l.ship_checked_at ? `${l.ship_discount_id || 'none'}${l.ship_promo ? '+promo' : ''}` : 'unknown';
    g.using[u] = (g.using[u] || 0) + 1;
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

function serviceXml(s, intl) {
  const t = intl ? 'InternationalShippingServiceOption' : 'ShippingServiceOptions';
  const parts = [`<ShippingService>${esc(val(s.ShippingService))}</ShippingService>`];
  if (s.ShippingServicePriority != null) parts.push(`<ShippingServicePriority>${esc(val(s.ShippingServicePriority))}</ShippingServicePriority>`);
  for (const f of ['ShippingServiceCost', 'ShippingServiceAdditionalCost', ...(intl ? [] : ['ShippingSurcharge'])]) if (s[f] != null) parts.push(money(f, num(s[f])));
  if (!intl && s.FreeShipping != null) parts.push(`<FreeShipping>${esc(val(s.FreeShipping))}</FreeShipping>`);
  if (intl) for (const loc of arr(s.ShipToLocation)) parts.push(`<ShipToLocation>${esc(val(loc))}</ShipToLocation>`);
  return `<${t}>${parts.join('')}</${t}>`;
}

// ReviseFixedPriceItem body. A listing on a shipping policy gets only the discount fields (its services
// come from the policy). One without a policy gets its own services back too, so they aren't lost.
export function buildApplyXml({ itemId, profileId, promo, details = null }) {
  const keep = details
    ? [...arr(details.ShippingServiceOptions).map((s) => serviceXml(s, false)), ...arr(details.InternationalShippingServiceOption).map((s) => serviceXml(s, true)),
      details.ShippingType ? `<ShippingType>${esc(val(details.ShippingType))}</ShippingType>` : ''].join('')
    : '';
  const fields = `${profileId !== undefined ? `<ShippingDiscountProfileID>${esc(profileId)}</ShippingDiscountProfileID>` : ''}${promo !== undefined ? `<PromotionalShippingDiscount>${promo ? 'true' : 'false'}</PromotionalShippingDiscount>` : ''}`;
  return `<Item><ItemID>${esc(itemId)}</ItemID><ShippingDetails>${keep}${fields}</ShippingDetails></Item>`;
}

async function getItem(lib, itemId, full = false) {
  const r = await trading(lib, 'GetItem', `<ItemID>${esc(itemId)}</ItemID>${full ? '<DetailLevel>ReturnAll</DetailLevel>' : ''}`);
  return arr(r.Item)[0] || {};
}
// Sorted, so a different order from eBay doesn't count as a change.
const services = (it) => [...new Set(arr(it.ShippingDetails?.ShippingServiceOptions).map((s) => String(val(s.ShippingService) ?? '')).filter(Boolean))].sort().join(',');
const policyId = (it) => String(it?.SellerProfiles?.SellerShippingProfile?.ShippingProfileID ?? '');
const policyLabel = (it) => policyName(it?.SellerProfiles?.SellerShippingProfile) || '';
const ended = (it) => ['Completed', 'Ended'].includes(String(val(it?.SellingStatus?.ListingStatus) ?? ''));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// eBay refusals that are about the listing itself, not the shipping change: skip it and carry on.
function skipReason(e) {
  const codes = e.ebay?.codes || [];
  if (codes.includes('291') || /revise ended listings/i.test(e.message)) return { reason: 'ended', error: 'This listing has ended on eBay.' };
  if (codes.includes('21920299') || /VideoID/i.test(e.message)) return { reason: 'video', error: 'eBay won\'t accept any change to this listing because its video isn\'t owned by your eBay account (eBay error 21920299). Remove or replace the video in Seller Hub, then try again.' };
  return null;
}

// A policy's name without its id and handling time: "Calculated: US_eBayStandardEnvelope , 3 busine (275074476018)"
// and "Calculated: US_eBayStandardEnvelope , 1 busine (286492499018)" are the same shipping, posted on
// a different day. eBay moves listings between such policies on its own when a listing's handling time
// doesn't match its policy (new listings go out with a 1-day handling time), so the move isn't a change
// the seller has to check.
export function policyFamily(name) {
  return String(name || '').replace(/\s*\(\d+\)\s*$/, '')
    .replace(/\s*,?\s*(\d+|same)\s*(-|\s)?\s*(busi\w*|day\w*)(\s+days?)?/ig, '')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}
export function handlingFlip(before, after) {
  const b = before?.SellerProfiles?.SellerShippingProfile; const a = after?.SellerProfiles?.SellerShippingProfile;
  const fb = policyFamily(b?.ShippingProfileName); const fa = policyFamily(a?.ShippingProfileName);
  return !!(fb && fa && fb === fa);
}

// What, if anything, the change did to the listing's shipping besides the discount fields.
// Only things CardDesk doesn't send count: a policy listing's services come from its policy,
// so for those only the policy itself is compared.
export function shippingDiff(before, after, { onPolicy }) {
  if (onPolicy) {
    const b = policyId(before); const a = policyId(after);
    if (!a) return { field: 'shipping policy', before: policyLabel(before) || b, after: '(none shown)', unknown: true };
    if (a !== b) return { field: 'shipping policy', before: policyLabel(before) || b, after: policyLabel(after) || a, ...(handlingFlip(before, after) ? { benign: true } : {}) };
    return null;
  }
  const b = services(before); const a = services(after);
  return a === b ? null : { field: 'shipping services', before: b || '(none)', after: a || '(none)' };
}

// choice: { flatRuleId?, calcRuleId?, promo? }  ruleId 'none' removes the rule from the listing.
async function applyOne(lib, row, choice) {
  const id = String(row.item_id);
  const title = row.title || null;
  const type = domesticType(row.raw?.ShippingDetails?.ShippingType);
  const want = type === 'flat' ? choice.flatRuleId : type === 'calculated' ? choice.calcRuleId : undefined;
  if (want === undefined && choice.promo === undefined) {
    return { item_id: id, title, ok: false, skipped: true, reason: 'type', error: type ? `Uses ${type} shipping; choose a ${type === 'flat' ? 'flat-rate' : 'calculated'} rule for it.` : 'This listing has no flat or calculated shipping.' };
  }
  const profileId = want === undefined ? undefined : want === 'none' || want === null || want === '' ? '0' : String(want);
  // Read in full, so the policy compared against is eBay's own, not CardDesk's stored copy (which can be
  // days old: eBay moves listings to a policy with another handling time by itself).
  const before = await getItem(lib, id, true);
  if (ended(before)) return { item_id: id, title, ok: false, skipped: true, reason: 'ended', error: 'This listing has ended on eBay.' };
  const onPolicy = !!(policyId(before) || policyOf(row.raw)?.ShippingProfileID);
  if (onPolicy && !policyId(before)) before.SellerProfiles = { SellerShippingProfile: policyOf(row.raw) };
  const call = row.listing_type && row.listing_type !== 'FixedPriceItem' ? 'ReviseItem' : 'ReviseFixedPriceItem';
  await trading(lib, call, buildApplyXml({ itemId: id, profileId, promo: choice.promo, details: onPolicy ? null : before.ShippingDetails }));
  let after = await getItem(lib, id, true);
  let diff = shippingDiff(before, after, { onPolicy });
  if (diff) {
    // Read once more, in full, before believing it: eBay's first read-back isn't always complete.
    await wait(lib.recheckMs ?? 1500);
    after = await getItem(lib, id, true);
    diff = shippingDiff(before, after, { onPolicy });
  }
  // The same shipping under another handling time: not a change to stop for.
  const flip = diff?.benign ? { policy_flip: { before: diff.before, after: diff.after } } : {};
  if (diff?.benign) diff = null;
  if (diff) {
    console.error('shipping apply: listing looks different', JSON.stringify({ item_id: id, ...diff }));
    if (diff.unknown) {
      return { item_id: id, title, ok: false, skipped: true, reason: 'unconfirmed', error: 'eBay didn\'t show this listing\'s shipping policy after the change, so CardDesk couldn\'t confirm it. Check it on eBay.', ...diff };
    }
    return { item_id: id, title, ok: false, skipped: true, alarm: true, reason: 'changed', error: `eBay shows a different ${diff.field} after the change: "${diff.before}" → "${diff.after}". Check it on eBay.`, ...diff };
  }
  const sd = after.ShippingDetails || {};
  const nowId = String(val(sd.ShippingDiscountProfileID) ?? '0') || '0';
  const nowPromo = String(val(sd.PromotionalShippingDiscount)) === 'true';
  const stuck = (profileId === undefined || nowId === profileId) && (choice.promo === undefined || nowPromo === !!choice.promo);
  return { item_id: id, title, ok: stuck, discount_id: nowId === '0' ? null : nowId, promo: nowPromo, on_policy: onPolicy, ...flip,
    read_back: { SellerProfiles: after.SellerProfiles || null, ShippingDetails: after.ShippingDetails || null },
    ...(stuck ? {} : { error: onPolicy ? 'eBay kept the shipping policy\'s setting.' : 'eBay didn\'t keep the change.', policy_ignored: onPolicy }) };
}

export const POLICY_NOTE = 'eBay kept the shipping policy\'s own setting for these listings. In Seller Hub open Account → Business policies, edit that shipping policy, tick "Apply shipping discount" (and "promotional shipping rule" if you use one), and save: every listing on the policy then uses your rules.';
export const MAX_ALARMS = 3;        // real shipping changes in one request before stopping everything
const BUDGET_MS = 18000;            // stop starting new listings after this, well inside the 30 s limit
const PROBE = 3;                    // listings tried one at a time before going 4 at a time

export async function applyShippingRules(lib, { itemIds = [], flatRuleId, calcRuleId, promo } = {}) {
  const started = Date.now();
  const budget = lib.budgetMs ?? BUDGET_MS;
  const ids = [...new Set(itemIds.map(String))];
  if (!ids.length) throw bad('Choose at least one listing.');
  if (flatRuleId === undefined && calcRuleId === undefined && promo === undefined) throw bad('Choose a rule (or "none") for flat-rate or calculated shipping, or turn the promotional rule on or off.');
  const batch = ids.slice(0, MAX_APPLY);
  if (promo === true || (flatRuleId && flatRuleId !== 'none') || (calcRuleId && calcRuleId !== 'none')) {
    const rules = await getShippingRules(lib);
    if (promo === true && !rules.promo) throw bad('There\'s no promotional shipping rule yet. Make one first.');
    if (flatRuleId && flatRuleId !== 'none' && !rules.flat.some((r) => r.id === String(flatRuleId))) throw bad('That flat-rate rule isn\'t on your eBay account. Refresh the rules.');
    if (calcRuleId && calcRuleId !== 'none' && !rules.calculated.some((r) => r.id === String(calcRuleId))) throw bad('That calculated rule isn\'t on your eBay account. Refresh the rules.');
  }
  const { data, error } = await lib.db.from('ebay_listings').select('item_id, title, status, listing_type, raw').eq('user_id', lib.userId).in('item_id', batch);
  if (error) throw error;
  const rows = new Map((data || []).map((r) => [String(r.item_id), r]));
  const choice = { flatRuleId, calcRuleId, promo };
  const results = [];
  const run = async (id) => {
    const row = rows.get(id);
    if (!row) return { item_id: id, ok: false, skipped: true, reason: 'unknown', error: 'Not one of your listings in CardDesk. Refresh your listings.' };
    if (row.status && row.status !== 'Active') return { item_id: id, title: row.title, ok: false, skipped: true, reason: 'ended', error: 'This listing has ended on eBay.' };
    try { return await applyOne(lib, row, choice); } catch (e) {
      if (e.status === 409) throw e;
      const s = skipReason(e);
      return { item_id: id, title: row.title, ok: false, ...(s ? { skipped: true, ...s } : { error: e.message }) };
    }
  };
  const outOfTime = () => Date.now() - started > budget;
  let stop = null;
  let i = 0;
  // A few one at a time: if eBay keeps the policy's own setting, stop before touching the rest.
  while (i < batch.length && i < PROBE && !outOfTime()) {
    const r = await run(batch[i++]);
    results.push(r);
    if (r.policy_ignored) { stop = 'policy'; break; }
    if (r.ok) break;
  }
  while (!stop && i < batch.length && !outOfTime()) {
    const part = await Promise.all(batch.slice(i, i + 4).map(run));
    i += part.length;
    results.push(...part);
    if (results.filter((r) => r.alarm).length >= MAX_ALARMS) stop = 'alarm';
  }
  const done = results.filter((r) => r.ok);
  const now = new Date().toISOString();
  // Store what eBay shows now, so the groups (by shipping policy) match eBay on the next pass.
  for (const r of results.filter((x) => x.read_back)) {
    const old = rows.get(r.item_id)?.raw || {};
    const raw = { ...old, ...(r.read_back.SellerProfiles ? { SellerProfiles: r.read_back.SellerProfiles } : {}), ...(r.read_back.ShippingDetails ? { ShippingDetails: { ...(old.ShippingDetails || {}), ...r.read_back.ShippingDetails } } : {}) };
    await lib.db.from('ebay_listings').update({ raw, ...(r.ok ? { ship_discount_id: r.discount_id, ship_promo: r.promo, ship_checked_at: now } : {}) }).eq('user_id', lib.userId).eq('item_id', r.item_id);
    delete r.read_back;
  }
  const gone = results.filter((r) => r.reason === 'ended').map((r) => r.item_id);
  if (gone.length) await lib.db.from('ebay_listings').update({ status: 'Ended' }).eq('user_id', lib.userId).in('item_id', gone);
  const flips = results.filter((r) => r.policy_flip);
  const untried = batch.slice(i);
  const skipped = results.filter((r) => !r.ok).map(({ item_id, title, reason, error: why, field, before, after }) => ({ item_id, title, reason: reason || 'error', error: why, ...(field ? { field, before, after } : {}) }));
  return {
    changed: done.length,
    changed_listings: done.map((r) => ({ item_id: r.item_id, title: r.title })),
    skipped,
    results,
    // What's left for the next call (the screen and the AI connector carry on with it).
    remaining: stop ? [] : [...untried, ...ids.slice(MAX_APPLY)],
    not_tried: stop ? untried : [],
    ...(stop === 'policy' ? { stopped: 'policy', note: POLICY_NOTE } : {}),
    ...(stop === 'alarm' ? { stopped: 'alarm', note: `Stopped: ${MAX_ALARMS} listings showed a different shipping policy or services after the change, so nothing else was changed. They're listed below; check them on eBay.` } : {}),
    ...(!stop && results.some((r) => r.policy_ignored) ? { note: POLICY_NOTE } : {}),
    ...(flips.length ? { handling_moves: flips.map((r) => ({ item_id: r.item_id, before: r.policy_flip.before, after: r.policy_flip.after })),
      handling_note: `eBay moved ${flips.length} listing${flips.length === 1 ? '' : 's'} to the same shipping with another handling time (for example 3 business days to 1). That's eBay matching the listing's handling time, not a shipping change; the rule was applied.` } : {}),
  };
}
