// Shipping tier after a price change.
// The seller ships cards under the cutoff ($20 unless Snap settings say otherwise) in an envelope and
// cards at or above it as a parcel. A price change (ReviseInventoryStatus) never touches shipping, so a
// card cut from $23.89 to $9.89 kept its parcel policy and the buyer paid parcel postage. After a price
// change that crosses the cutoff, this moves the listing to the other tier's shipping policy with
// ReviseFixedPriceItem (SellerProfiles only: price, title, Best Offer and photos are not sent), then reads
// the listing back to confirm the policy, the price and Best Offer.
//
// Which policy: the one most of the seller's live listings use for that tier now (eBay's own read-back,
// stored by the listings sync), falling back to the learned listing setup. Listings on a policy that is
// neither an envelope nor a parcel policy (for example a free-shipping policy) are left alone.
// Two eBay calls per listing that crosses; none for the rest.
import { tradingCall } from './trading-price.js';
import { responseOf, wrap } from './ebay-listing.js';

const esc = (s) => String(s ?? '').replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const text = (v) => (v == null ? null : typeof v === 'object' ? (v['#text'] ?? null) : String(v));

export const DEFAULT_CUTOFF = 20;
export const cutoffOf = (settings = {}) => {
  const n = Number(settings?.snapShipCutoff ?? DEFAULT_CUTOFF);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_CUTOFF;
};
export const tierFor = (price, cutoff = DEFAULT_CUTOFF) => (Number(price) < cutoff ? 'envelope' : 'parcel');
// The tier a shipping policy belongs to, by its name ("Calculated: US_eBayStandardEnvelope , 1 busine…").
export const policyTier = (name) => (/envelope/i.test(name || '') ? 'envelope' : /parcel|ground|priority/i.test(name || '') ? 'parcel' : null);

const policyOf = (raw) => raw?.SellerProfiles?.SellerShippingProfile || null;
const policyId = (p) => (p?.ShippingProfileID != null ? String(text(p.ShippingProfileID)) : null);
const policyName = (p) => (p ? String(text(p.ShippingProfileName) || '') : '');

// The policy each tier uses on most live listings now.
export function tierPolicies(listings = [], templates = null) {
  const counts = { envelope: new Map(), parcel: new Map() };
  for (const l of listings) {
    const p = policyOf(l.raw);
    const id = policyId(p);
    const tier = policyTier(policyName(p));
    if (!id || !tier) continue;
    const m = counts[tier];
    m.set(id, { id, name: policyName(p), n: (m.get(id)?.n || 0) + 1 });
  }
  const top = (m) => [...m.values()].sort((a, b) => b.n - a.n)[0] || null;
  const learned = templates?.policies || {};
  return {
    envelope: top(counts.envelope) || (learned.envelope ? { id: String(learned.envelope.id), name: learned.envelope.name } : null),
    parcel: top(counts.parcel) || (learned.parcel ? { id: String(learned.parcel.id), name: learned.parcel.name } : null),
  };
}

// Which of the price changes need their shipping moved. results: revisePrices output; listings: ebay_listings rows.
export function retierPlan({ changes = [], results = [], listings = [], policies, cutoff = DEFAULT_CUTOFF }) {
  const ok = new Map(results.filter((r) => r.ok).map((r) => [String(r.itemId), r]));
  const byId = new Map(listings.map((l) => [String(l.item_id), l]));
  const plan = []; const skipped = [];
  for (const c of changes) {
    const id = String(c.itemId);
    const r = ok.get(id);
    const l = byId.get(id);
    if (!r || !l) continue;
    const oldPrice = Number(c.oldPrice ?? l.price);
    const newPrice = Number(r.price ?? c.newPrice);
    if (!Number.isFinite(oldPrice) || tierFor(oldPrice, cutoff) === tierFor(newPrice, cutoff)) continue;
    const want = tierFor(newPrice, cutoff);
    const cur = policyOf(l.raw);
    const curTier = policyTier(policyName(cur));
    if (curTier === want) continue;   // already on the right tier
    if (!curTier) { skipped.push({ item_id: id, reason: 'custom_policy', note: `Kept its own shipping policy "${policyName(cur) || 'none'}". Check its shipping on eBay.` }); continue; }
    const target = policies?.[want];
    if (!target?.id) { skipped.push({ item_id: id, reason: 'no_policy', note: `No ${want} shipping policy found on your listings. Check its shipping on eBay.` }); continue; }
    plan.push({ item_id: id, old_price: oldPrice, new_price: newPrice, from: { id: policyId(cur), name: policyName(cur), tier: curTier }, to: { id: target.id, name: target.name, tier: want } });
  }
  return { plan, skipped };
}

export const buildRetierXml = (itemId, profileId) => wrap('ReviseFixedPriceItem',
  `<Item><ItemID>${esc(itemId)}</ItemID><SellerProfiles><SellerShippingProfile><ShippingProfileID>${esc(profileId)}</ShippingProfileID></SellerShippingProfile></SellerProfiles></Item>`);
const getItemXml = (itemId) => wrap('GetItem', `<ItemID>${esc(itemId)}</ItemID><DetailLevel>ReturnAll</DetailLevel>`);

// Moves one listing and reads it back. A read-back on the right tier counts even if eBay chose a
// different policy of that tier (it does this when the handling time differs).
export async function retierOne(token, step, call = tradingCall) {
  const { errors } = responseOf(await call(token, 'ReviseFixedPriceItem', buildRetierXml(step.item_id, step.to.id)), 'ReviseFixedPriceItem');
  if (errors.length) return { ...step, ok: false, error: errors.join('; ') };
  const { r, errors: readErr } = responseOf(await call(token, 'GetItem', getItemXml(step.item_id)), 'GetItem');
  const item = r.Item?.[0];
  if (readErr.length || !item) return { ...step, ok: false, verified: false, error: `Changed, but couldn't read it back: ${readErr.join('; ') || 'no item'}` };
  const p = item.SellerProfiles?.SellerShippingProfile;
  const now = { id: policyId(p), name: policyName(p), tier: policyTier(policyName(p)) };
  const price = Number(text(item.StartPrice) ?? text(item.SellingStatus?.CurrentPrice));
  const checks = [];
  if (now.tier !== step.to.tier) checks.push(`eBay shows shipping policy "${now.name || 'none'}"`);
  if (Number.isFinite(price) && Math.abs(price - step.new_price) > 0.005) checks.push(`eBay shows price $${price.toFixed(2)}`);
  return { ...step, now, ok: checks.length === 0, verified: true, best_offer: String(text(item.BestOfferDetails?.BestOfferEnabled)) === 'true',
    ...(checks.length ? { error: `${checks.join('; ')}. Check it on eBay.` } : {}),
    read_back: { SellerProfiles: item.SellerProfiles || null, ShippingDetails: item.ShippingDetails || null } };
}

// After revisePrices. Stores what eBay shows so grouping and the next change start from it.
// Never throws: a shipping problem is reported next to a price change that already worked.
export async function retierAfterPriceChange({ db, userId, token, changes, results, settings = {}, templates = null, call = tradingCall }) {
  if (settings?.snapShipRetier === false) return { moved: [], skipped: [], off: true };
  try {
    const { data: listings, error } = await db.from('ebay_listings').select('item_id, price, status, raw').eq('user_id', userId).eq('status', 'Active');
    if (error) throw new Error(error.message);
    const cutoff = cutoffOf(settings);
    const { plan, skipped } = retierPlan({ changes, results, listings: listings || [], policies: tierPolicies(listings || [], templates), cutoff });
    const moved = [];
    for (const step of plan) {
      let r;
      try { r = await retierOne(token, step, call); } catch (e) { r = { ...step, ok: false, error: e.message }; }
      if (r.read_back) {
        const row = (listings || []).find((l) => String(l.item_id) === step.item_id);
        const raw = { ...(row?.raw || {}), ...(r.read_back.SellerProfiles ? { SellerProfiles: r.read_back.SellerProfiles } : {}), ...(r.read_back.ShippingDetails ? { ShippingDetails: r.read_back.ShippingDetails } : {}) };
        await db.from('ebay_listings').update({ raw }).eq('user_id', userId).eq('item_id', step.item_id);
      }
      const { read_back, ...out } = r;
      moved.push(out);
    }
    return { moved, skipped, cutoff };
  } catch (e) {
    console.error('shipping tier after price change failed', e.message);
    return { moved: [], skipped: [], error: `Prices changed, but CardDesk couldn't check shipping: ${e.message}` };
  }
}

// One line per listing for the screen and the AI connector.
export function retierNotes(out) {
  const notes = new Map();
  for (const m of out?.moved || []) {
    notes.set(m.item_id, m.ok
      ? `Shipping moved to ${m.to.tier} ("${m.now?.name || m.to.name}") for the new price.`
      : `Price changed, but shipping is still ${m.from.tier}: ${m.error}`);
  }
  for (const s of out?.skipped || []) notes.set(s.item_id, s.note);
  return notes;
}

