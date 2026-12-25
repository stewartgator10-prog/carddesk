// Shipping tier after a price change: a cut below $20 moves a parcel listing to the envelope policy,
// a raise to $20+ moves an envelope listing to parcel. eBay is always simulated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tierFor, policyTier, tierPolicies, retierPlan, buildRetierXml, retierAfterPriceChange, retierNotes } from '../netlify/lib/ship-tier.js';
import { fakeDb } from './fake-db.js';

const U = 'u1';
const ENV1 = { ShippingProfileID: '286492499018', ShippingProfileName: 'Calculated: US_eBayStandardEnvelope , 1 busine (286492499018)' };
const ENV3 = { ShippingProfileID: '286492855018', ShippingProfileName: 'Calculated: US_eBayStandardEnvelope , 3 busine (286492855018)' };
const PARCEL = { ShippingProfileID: '274881268018', ShippingProfileName: 'Calculated: USPSParcel , 3 business days (274881268018)' };
const FREE = { ShippingProfileID: '278417233018', ShippingProfileName: 'Free Domestic Shipping under20 Dollars' };
const row = (item_id, price, ship) => ({ user_id: U, item_id, price, status: 'Active', listing_type: 'FixedPriceItem', title: `Card ${item_id}`, raw: { SellerProfiles: { SellerShippingProfile: ship } } });

const listings = () => [
  row('talion', 23.89, PARCEL), row('a', 5, ENV1), row('b', 6, ENV1), row('c', 7, ENV3),
  row('d', 30, PARCEL), row('free', 25, FREE), row('cheap', 8, ENV1),
];

const getItemXml = ({ id, price, ship, bo = 'true' }) => `<GetItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack><Item><ItemID>${id}</ItemID>
  <StartPrice currencyID="USD">${price}</StartPrice><BestOfferDetails><BestOfferEnabled>${bo}</BestOfferEnabled></BestOfferDetails>
  <SellerProfiles><SellerShippingProfile><ShippingProfileID>${ship.ShippingProfileID}</ShippingProfileID><ShippingProfileName>${ship.ShippingProfileName}</ShippingProfileName></SellerShippingProfile></SellerProfiles>
  <ShippingDetails><ShippingType>Calculated</ShippingType></ShippingDetails></Item></GetItemResponse>`;
const ok = '<ReviseFixedPriceItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack></ReviseFixedPriceItemResponse>';

// A fake eBay: ReviseFixedPriceItem sets the policy, GetItem reads it back (optionally as another policy).
function fakeEbay(prices, { readBackAs = null, refuse = false } = {}) {
  const calls = []; const policy = {};
  const call = async (_t, name, xml) => {
    calls.push({ name, xml });
    const id = xml.match(/<ItemID>([^<]+)<\/ItemID>/)[1];
    if (name === 'ReviseFixedPriceItem') {
      if (refuse) return '<ReviseFixedPriceItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><SeverityCode>Error</SeverityCode><LongMessage>Policy not found.</LongMessage></Errors></ReviseFixedPriceItemResponse>';
      const pid = xml.match(/<ShippingProfileID>([^<]+)</)[1];
      policy[id] = readBackAs || [ENV1, ENV3, PARCEL].find((p) => p.ShippingProfileID === pid);
      return ok;
    }
    return getItemXml({ id, price: prices[id], ship: policy[id] });
  };
  return { call, calls };
}

test('tiers: under $20 is envelope, $20 and up parcel; policies are told apart by name', () => {
  assert.deepEqual([tierFor(19.99), tierFor(20), tierFor(9.89)], ['envelope', 'parcel', 'envelope']);
  assert.deepEqual([policyTier(ENV1.ShippingProfileName), policyTier(PARCEL.ShippingProfileName), policyTier(FREE.ShippingProfileName)], ['envelope', 'parcel', null]);
});

test('the target policy is the one most live listings use for the tier, not a stale learned one', () => {
  const p = tierPolicies(listings(), { policies: { envelope: { id: '275074476018', name: 'old 3-day envelope' }, parcel: { id: '274881268018', name: 'parcel' } } });
  assert.equal(p.envelope.id, '286492499018');
  assert.equal(p.parcel.id, '274881268018');
  assert.equal(tierPolicies([], { policies: { envelope: { id: '275074476018', name: 'x' } } }).envelope.id, '275074476018');
});

test('only changes that cross the cutoff and sit on the wrong tier are planned; custom policies are left alone', () => {
  const ls = listings();
  const changes = [
    { itemId: 'talion', oldPrice: 23.89, newPrice: 9.89 },   // parcel -> envelope
    { itemId: 'cheap', oldPrice: 8, newPrice: 24 },           // envelope -> parcel
    { itemId: 'd', oldPrice: 30, newPrice: 25 },              // stays parcel
    { itemId: 'free', oldPrice: 25, newPrice: 12 },           // crosses, but a free-shipping policy
    { itemId: 'a', oldPrice: 5, newPrice: 4 },                // stays envelope
  ];
  const results = changes.map((c) => ({ itemId: c.itemId, ok: true, price: c.newPrice }));
  const { plan, skipped } = retierPlan({ changes, results, listings: ls, policies: tierPolicies(ls) });
  assert.deepEqual(plan.map((p) => [p.item_id, p.from.tier, p.to.tier, p.to.id]), [['talion', 'parcel', 'envelope', '286492499018'], ['cheap', 'envelope', 'parcel', '274881268018']]);
  assert.deepEqual(skipped.map((s) => [s.item_id, s.reason]), [['free', 'custom_policy']]);
  // A failed price change moves nothing.
  assert.equal(retierPlan({ changes: [changes[0]], results: [{ itemId: 'talion', ok: false }], listings: ls, policies: tierPolicies(ls) }).plan.length, 0);
});

test('the revise sends only the shipping policy: no price, title, Best Offer or photos', () => {
  const xml = buildRetierXml('407427095197', '286492499018');
  assert.match(xml, /<ReviseFixedPriceItemRequest/);
  assert.match(xml, /<SellerShippingProfile><ShippingProfileID>286492499018<\/ShippingProfileID><\/SellerShippingProfile>/);
  for (const t of ['StartPrice', 'Title', 'BestOffer', 'PictureDetails', 'ShippingDetails', 'Description', 'Quantity']) assert.doesNotMatch(xml, new RegExp(t));
});

test('Talion case: a cut from $23.89 to $9.89 ends on the envelope policy, read back from eBay and stored', async () => {
  const db = fakeDb({ ebay_listings: listings() });
  const ebay = fakeEbay({ talion: '9.89' });
  const changes = [{ itemId: 'talion', oldPrice: 23.89, newPrice: 9.89 }];
  const out = await retierAfterPriceChange({ db, userId: U, token: 't', changes, results: [{ itemId: 'talion', ok: true, price: 9.89 }], call: ebay.call });
  assert.deepEqual(ebay.calls.map((c) => c.name), ['ReviseFixedPriceItem', 'GetItem']);
  assert.equal(out.moved[0].ok, true);
  assert.equal(out.moved[0].now.id, '286492499018');
  const stored = db.tables.ebay_listings.find((l) => l.item_id === 'talion');
  assert.equal(stored.raw.SellerProfiles.SellerShippingProfile.ShippingProfileID, '286492499018');
  assert.match(retierNotes(out).get('talion'), /moved to envelope/);
});

test('eBay picking another envelope policy (other handling time) still counts; a parcel read-back does not', async () => {
  const db = fakeDb({ ebay_listings: listings() });
  const changes = [{ itemId: 'talion', oldPrice: 23.89, newPrice: 9.89 }];
  const results = [{ itemId: 'talion', ok: true, price: 9.89 }];
  const flip = await retierAfterPriceChange({ db, userId: U, token: 't', changes, results, call: fakeEbay({ talion: '9.89' }, { readBackAs: ENV3 }).call });
  assert.equal(flip.moved[0].ok, true);
  const db2 = fakeDb({ ebay_listings: listings() });
  const kept = await retierAfterPriceChange({ db: db2, userId: U, token: 't', changes, results, call: fakeEbay({ talion: '9.89' }, { readBackAs: PARCEL }).call });
  assert.equal(kept.moved[0].ok, false);
  assert.match(kept.moved[0].error, /USPSParcel/);
  assert.match(retierNotes(kept).get('talion'), /still parcel/);
});

test('a price that reads back different, or a refused revise, is reported, never thrown', async () => {
  const changes = [{ itemId: 'talion', oldPrice: 23.89, newPrice: 9.89 }];
  const results = [{ itemId: 'talion', ok: true, price: 9.89 }];
  const wrongPrice = await retierAfterPriceChange({ db: fakeDb({ ebay_listings: listings() }), userId: U, token: 't', changes, results, call: fakeEbay({ talion: '23.89' }).call });
  assert.match(wrongPrice.moved[0].error, /price \$23\.89/);
  const refused = await retierAfterPriceChange({ db: fakeDb({ ebay_listings: listings() }), userId: U, token: 't', changes, results, call: fakeEbay({}, { refuse: true }).call });
  assert.equal(refused.moved[0].ok, false);
  assert.match(refused.moved[0].error, /Policy not found/);
});

test('a seller can turn it off in settings; no eBay calls then', async () => {
  const ebay = fakeEbay({ talion: '9.89' });
  const out = await retierAfterPriceChange({ db: fakeDb({ ebay_listings: listings() }), userId: U, token: 't', settings: { snapShipRetier: false },
    changes: [{ itemId: 'talion', oldPrice: 23.89, newPrice: 9.89 }], results: [{ itemId: 'talion', ok: true, price: 9.89 }], call: ebay.call });
  assert.equal(out.off, true);
  assert.equal(ebay.calls.length, 0);
});

test('AI connector: change_listing_prices moves shipping on a cut across $20 and says so', async () => {
  const { changeListingPrices } = await import('../netlify/lib/mcp-tools.js');
  const db = fakeDb({ ebay_listings: listings(), price_changes: [], settings: [], ebay_accounts: [] });
  const ebay = fakeEbay({ talion: '9.89' });
  const out = await changeListingPrices({ db, userId: U, getToken: async () => 'tok', deps: {
    tradingCall: ebay.call,
    revisePrices: async (_t, list) => list.map((c) => ({ itemId: c.itemId, ok: true, price: c.newPrice, error: null, warnings: [] })),
  } }, { changes: [{ item_id: 'talion', new_price: 9.89 }], user_confirmed: true, confirm_large_changes: true });
  assert.equal(out.changed, 1);
  assert.deepEqual(out.shipping_moved.map((m) => [m.item_id, m.ok]), [['talion', true]]);
  assert.match(out.results[0].notes[0], /moved to envelope/);
  assert.equal(db.tables.ebay_listings.find((l) => l.item_id === 'talion').price, 9.89);
});
