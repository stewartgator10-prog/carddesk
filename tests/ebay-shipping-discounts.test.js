import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeDb } from './fake-db.js';
import { buildRuleXml, parseRules, buildApplyXml, applyShippingRules, saveShippingRule, shippingGroups, POLICY_NOTE } from '../netlify/lib/ebay-shipping-discounts.js';
import { xml as xmlParser } from '../netlify/lib/ebay-seller.js';

const U = 'u1';
const envelope = { SellerShippingProfile: { ShippingProfileID: '275074476018', ShippingProfileName: 'Calculated: US_eBayStandardEnvelope , 3 busine (275074476018)' } };
const listing = (id, extra = {}) => ({ user_id: U, item_id: id, title: `Card ${id}`, price: 5, status: 'Active', listing_type: 'FixedPriceItem', raw: { ShippingDetails: { ShippingType: 'Calculated' }, SellerProfiles: envelope }, ...extra });

const RULES_XML = `<?xml version="1.0"?><GetShippingDiscountProfilesResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack>
<CurrencyID>USD</CurrencyID>
<FlatShippingDiscount><DiscountName>EachAdditionalAmount</DiscountName><DiscountProfile><DiscountProfileID>111</DiscountProfileID><DiscountProfileName>Extra free</DiscountProfileName><EachAdditionalAmount currencyID="USD">0.0</EachAdditionalAmount></DiscountProfile>
<DiscountProfile><DiscountProfileID>112</DiscountProfileID><DiscountProfileName>Half</DiscountProfileName><EachAdditionalPercentOff>0.5</EachAdditionalPercentOff></DiscountProfile></FlatShippingDiscount>
<CalculatedShippingDiscount><DiscountName>CombinedItemWeight</DiscountName><DiscountProfile><DiscountProfileID>221</DiscountProfileID><DiscountProfileName>One package</DiscountProfileName></DiscountProfile></CalculatedShippingDiscount>
<PromotionalShippingDiscount>true</PromotionalShippingDiscount>
<PromotionalShippingDiscountDetails><DiscountName>ShippingCostXForItemCountN</DiscountName><ShippingCost currencyID="USD">0.0</ShippingCost><ItemCount>3</ItemCount></PromotionalShippingDiscountDetails>
<CombinedDuration>Days_14</CombinedDuration></GetShippingDiscountProfilesResponse>`;

// A fake eBay Trading API: answers by call name; listings keep their discount fields unless `ignore` is set.
function fakeEbay({ ignore = false, dropServices = false, policy = true } = {}) {
  const items = {};
  const calls = [];
  const item = (id) => (items[id] ||= { discount: '0', promo: false });
  const fetchImpl = async (url, init) => {
    const name = init.headers['X-EBAY-API-CALL-NAME'];
    calls.push({ name, body: init.body });
    const ok = (inner) => new Response(`<?xml version="1.0"?><${name}Response xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Success</Ack>${inner}</${name}Response>`, { status: 200 });
    if (name === 'GetShippingDiscountProfiles') return ok(RULES_XML.replace(/^[\s\S]*?<Ack>Success<\/Ack>/, '').replace('</GetShippingDiscountProfilesResponse>', ''));
    const id = (init.body.match(/<ItemID>([^<]+)<\/ItemID>/) || [])[1];
    if (name === 'GetItem') {
      const it = item(id);
      const services = it.lost ? '' : '<ShippingServiceOptions><ShippingService>USPSFirstClass</ShippingService><ShippingServiceCost currencyID="USD">1.25</ShippingServiceCost></ShippingServiceOptions>';
      const prof = policy ? '<SellerProfiles><SellerShippingProfile><ShippingProfileID>275074476018</ShippingProfileID></SellerShippingProfile></SellerProfiles>' : '';
      return ok(`<Item><ItemID>${id}</ItemID>${prof}<ShippingDetails>${services}<ShippingType>Calculated</ShippingType><ShippingDiscountProfileID>${it.discount}</ShippingDiscountProfileID><PromotionalShippingDiscount>${it.promo}</PromotionalShippingDiscount></ShippingDetails></Item>`);
    }
    if (name === 'ReviseFixedPriceItem') {
      const it = item(id);
      if (dropServices) it.lost = true;
      if (!ignore) {
        const d = init.body.match(/<ShippingDiscountProfileID>([^<]+)</); if (d) it.discount = d[1];
        const p = init.body.match(/<PromotionalShippingDiscount>([^<]+)</); if (p) it.promo = p[1] === 'true';
      }
      return ok(`<ItemID>${id}</ItemID>`);
    }
    if (name === 'SetShippingDiscountProfiles') return ok('');
    throw new Error(`unexpected ${name}`);
  };
  return { fetchImpl, calls, items };
}

test('reads the account rules in plain words', () => {
  const r = parseRules(xmlParser.parse(RULES_XML).GetShippingDiscountProfilesResponse);
  assert.equal(r.combine_days, 14);
  assert.deepEqual(r.flat.map((x) => [x.id, x.kind, x.summary]), [['111', 'each_extra_ships_for', 'Each extra card ships free'], ['112', 'each_extra_pct_off', '50% off shipping for each extra card']]);
  assert.deepEqual(r.calculated.map((x) => [x.id, x.summary]), [['221', 'Weighed as one package (buyer pays shipping once)']]);
  assert.equal(r.promo.summary, 'Free shipping when the buyer buys 3+ cards');
});

test('builds the rule requests eBay expects, and refuses bad numbers', () => {
  const a = buildRuleXml({ kind: 'each_extra_ships_for', amount: 0 });
  assert.match(a.xml, /<ModifyActionCode>Add<\/ModifyActionCode><FlatShippingDiscount><DiscountName>EachAdditionalAmount<\/DiscountName><DiscountProfile><DiscountProfileName>Each extra card ships free<\/DiscountProfileName><EachAdditionalAmount currencyID="USD">0.00<\/EachAdditionalAmount>/);
  assert.match(buildRuleXml({ kind: 'each_extra_pct_off', pct: 25 }).xml, /<EachAdditionalPercentOff>0.25</);
  assert.match(buildRuleXml({ kind: 'weight_off', ounces: 2 }).xml, /<CalculatedShippingDiscount><DiscountName>WeightOff<\/DiscountName>.*<WeightOff unit="oz" measurementSystem="English">2<\/WeightOff>/);
  assert.match(buildRuleXml({ kind: 'combine_weight', action: 'update', id: '221', name: 'One box' }).xml, /<ModifyActionCode>Update<\/ModifyActionCode><CalculatedShippingDiscount><DiscountName>CombinedItemWeight<\/DiscountName><DiscountProfile><DiscountProfileID>221<\/DiscountProfileID><DiscountProfileName>One box</);
  assert.match(buildRuleXml({ kind: 'each_extra_off', action: 'delete', id: '9' }).xml, /<ModifyActionCode>Delete<\/ModifyActionCode><FlatShippingDiscount>.*<DiscountProfileID>9</);
  const p = buildRuleXml({ kind: 'promo_spend', cost: 0, orderAmount: 25 });
  assert.match(p.xml, /<PromotionalShippingDiscountDetails><DiscountName>ShippingCostXForAmountY<\/DiscountName><ShippingCost currencyID="USD">0.00<\/ShippingCost><OrderAmount currencyID="USD">25.00<\/OrderAmount>/);
  assert.equal(p.summary, 'Free shipping when the buyer spends $25+');
  assert.match(buildRuleXml({ combineDays: 7 }).xml, /<CombinedDuration>Days_7</);
  assert.match(buildRuleXml({ combineDays: 0 }).xml, /Ineligible/);
  assert.throws(() => buildRuleXml({ combineDays: 10 }), /one of 0, 3, 5, 7, 14, 30/);
  assert.throws(() => buildRuleXml({ kind: 'each_extra_pct_off', pct: 150 }), /1 to 100/);
  assert.throws(() => buildRuleXml({ kind: 'promo_items', itemCount: 1 }), /2 to 100/);
  assert.throws(() => buildRuleXml({ kind: 'promo_cap', cost: 0 }), /more than \$0/);
  assert.throws(() => buildRuleXml({ kind: 'each_extra_off', action: 'update' }), /Which rule/);
  assert.throws(() => buildRuleXml({ kind: 'nope' }), /Choose a rule/);
});

test('policy listings get only the discount fields; others keep their services', () => {
  const x = buildApplyXml({ itemId: '1', profileId: '221', promo: true });
  assert.equal(x, '<Item><ItemID>1</ItemID><ShippingDetails><ShippingDiscountProfileID>221</ShippingDiscountProfileID><PromotionalShippingDiscount>true</PromotionalShippingDiscount></ShippingDetails></Item>');
  const y = buildApplyXml({ itemId: '2', profileId: '0', details: { ShippingType: 'Flat', ShippingServiceOptions: { ShippingService: 'USPSFirstClass', ShippingServicePriority: '1', ShippingServiceCost: { '#text': '1.25', '@_currencyID': 'USD' } } } });
  assert.match(y, /<ShippingServiceOptions><ShippingService>USPSFirstClass<\/ShippingService><ShippingServicePriority>1<\/ShippingServicePriority><ShippingServiceCost currencyID="USD">1.25<\/ShippingServiceCost><\/ShippingServiceOptions><ShippingType>Flat<\/ShippingType><ShippingDiscountProfileID>0</);
});

test('applies a calculated rule, reads each listing back, and records it', async () => {
  const db = fakeDb({ ebay_listings: [listing('1'), listing('2'), listing('3', { raw: { ShippingDetails: { ShippingType: 'Flat' }, SellerProfiles: envelope } })] });
  const eb = fakeEbay();
  const r = await applyShippingRules({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl }, { itemIds: ['1', '2', '3'], calcRuleId: '221' });
  assert.equal(r.changed, 2);
  assert.equal(r.results.find((x) => x.item_id === '3').skipped, true);
  assert.match(r.results.find((x) => x.item_id === '3').error, /flat-rate rule/);
  assert.equal(eb.items['1'].discount, '221');
  const rows = db.tables.ebay_listings;
  assert.equal(rows.find((x) => x.item_id === '1').ship_discount_id, '221');
  assert.ok(rows.find((x) => x.item_id === '2').ship_checked_at);
  assert.equal(rows.find((x) => x.item_id === '3').ship_checked_at, undefined);
});

test('stops after the first listing when eBay keeps the shipping policy setting', async () => {
  const db = fakeDb({ ebay_listings: [listing('1'), listing('2'), listing('3')] });
  const eb = fakeEbay({ ignore: true });
  const r = await applyShippingRules({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl }, { itemIds: ['1', '2', '3'], calcRuleId: '221' });
  assert.equal(r.changed, 0);
  assert.equal(r.stopped, 'policy');
  assert.equal(r.note, POLICY_NOTE);
  assert.deepEqual(r.not_tried, ['2', '3']);
  assert.equal(eb.calls.filter((c) => c.name === 'ReviseFixedPriceItem').length, 1);
});

test('stops everything if a listing\'s shipping looks different afterwards', async () => {
  const db = fakeDb({ ebay_listings: [listing('1'), listing('2')] });
  const eb = fakeEbay({ dropServices: true });
  const r = await applyShippingRules({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl }, { itemIds: ['1', '2'], calcRuleId: '221' });
  assert.equal(r.stopped, 'alarm');
  assert.equal(r.results[0].alarm, true);
  assert.equal(eb.calls.filter((c) => c.name === 'ReviseFixedPriceItem').length, 1);
});

test('a listing without a policy sends its own services back; rule ids are checked; 25 per call', async () => {
  const noPolicy = listing('9', { raw: { ShippingDetails: { ShippingType: 'Calculated' } } });
  const db = fakeDb({ ebay_listings: [noPolicy] });
  const eb = fakeEbay({ policy: false });
  const r = await applyShippingRules({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl }, { itemIds: ['9'], calcRuleId: 'none', promo: true });
  assert.equal(r.changed, 1);
  const revise = eb.calls.find((c) => c.name === 'ReviseFixedPriceItem').body;
  assert.match(revise, /<ShippingService>USPSFirstClass<\/ShippingService>.*<ShippingDiscountProfileID>0<\/ShippingDiscountProfileID><PromotionalShippingDiscount>true</);
  await assert.rejects(applyShippingRules({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl }, { itemIds: ['9'], calcRuleId: '999' }), /isn't on your eBay account/);
  await assert.rejects(applyShippingRules({ db, userId: U, token: 't', fetchImpl: eb.fetchImpl }, { itemIds: ['9'] }), /Choose a rule/);
  const many = Array.from({ length: 30 }, (_, i) => String(100 + i));
  const db2 = fakeDb({ ebay_listings: many.map((id) => listing(id)) });
  const r2 = await applyShippingRules({ db: db2, userId: U, token: 't', fetchImpl: fakeEbay().fetchImpl }, { itemIds: many, calcRuleId: '221' });
  assert.equal(r2.changed, 25);
  assert.equal(r2.remaining.length, 5);
});

test('saving a rule sends it and returns the fresh list; groups listings by shipping policy', async () => {
  const eb = fakeEbay();
  const r = await saveShippingRule({ token: 't', fetchImpl: eb.fetchImpl }, { kind: 'promo_items', cost: 0, itemCount: 3 });
  assert.equal(r.summary, 'Free shipping when the buyer buys 3+ cards');
  assert.equal(r.rules.flat.length, 2);
  const set = eb.calls.find((c) => c.name === 'SetShippingDiscountProfiles').body;
  // eBay refuses a rule change without CombinedDuration (error 10009): the account's current 14 days goes back unchanged.
  assert.match(set, /<SetShippingDiscountProfilesRequest.*<CurrencyID>USD<\/CurrencyID><CombinedDuration>Days_14<\/CombinedDuration><ModifyActionCode>Add<\/ModifyActionCode>.*<ItemCount>3<\/ItemCount>/);
  const del = fakeEbay();
  await saveShippingRule({ token: 't', fetchImpl: del.fetchImpl }, { kind: 'promo_items', action: 'delete' });
  assert.match(del.calls.find((c) => c.name === 'SetShippingDiscountProfiles').body, /<CombinedDuration>Days_14<\/CombinedDuration><ModifyActionCode>Delete</);
  const days = fakeEbay();
  await saveShippingRule({ token: 't', fetchImpl: days.fetchImpl }, { combineDays: 30 });
  assert.deepEqual(days.calls.map((c) => c.name), ['SetShippingDiscountProfiles', 'GetShippingDiscountProfiles']);
  assert.match(days.calls[0].body, /<CombinedDuration>Days_30</);
  const db = fakeDb({ ebay_listings: [listing('1', { price: 2 }), listing('2', { price: 12, ship_discount_id: '221', ship_checked_at: 'x' }), listing('3', { raw: {} })] });
  const g = await shippingGroups({ db, userId: U });
  assert.equal(g[0].name, 'Calculated: US_eBayStandardEnvelope , 3 busine');
  assert.equal(g[0].count, 2);
  assert.deepEqual([g[0].min_price, g[0].max_price], [2, 12]);
  assert.deepEqual(g[0].using, { unknown: 1, 221: 1 });
  assert.equal(g[1].name, 'No shipping policy');
});


test('connector tools: nothing changes without a yes; a policy name picks its listings', async () => {
  const { setShippingRuleTool, applyShippingRulesTool } = await import('../netlify/lib/mcp-tools.js');
  const db = fakeDb({ ebay_listings: [listing('1'), listing('2', { raw: { ShippingDetails: { ShippingType: 'Calculated' }, SellerProfiles: { SellerShippingProfile: { ShippingProfileID: '5', ShippingProfileName: 'Parcel (5)' } } } })] });
  const eb = fakeEbay();
  const ctx = { db, userId: U, getToken: async () => 't', deps: { fetchImpl: eb.fetchImpl } };
  await assert.rejects(setShippingRuleTool(ctx, { kind: 'promo_items', shipping_cost: 0, min_items: 3 }), /Not saved yet[\s\S]*Free shipping when the buyer buys 3\+ cards/);
  await assert.rejects(applyShippingRulesTool(ctx, { shipping_policy: 'envelope', calculated_rule_id: '221' }), /1 LIVE eBay listing/);
  assert.equal(eb.calls.length, 0);
  const r = await applyShippingRulesTool(ctx, { shipping_policy: 'envelope', calculated_rule_id: '221', user_confirmed: true });
  assert.deepEqual(r.results.map((x) => x.item_id), ['1']);
  await assert.rejects(applyShippingRulesTool(ctx, { shipping_policy: 'nothing like it', user_confirmed: true }), /No live listings/);
});

test('an eBay refusal comes back with eBay\'s reason and code, and is logged without the token', async () => {
  const logged = [];
  const orig = console.error; console.error = (...a) => logged.push(a.join(' '));
  try {
    const rules = fakeEbay().fetchImpl;
    const fetchImpl = async (url, init) => init.headers['X-EBAY-API-CALL-NAME'] === 'GetShippingDiscountProfiles' ? rules(url, init) : new Response(`<?xml version="1.0"?><SetShippingDiscountProfilesResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Ack>Failure</Ack><Errors><ShortMessage>Bad rule</ShortMessage><LongMessage>The promotional shipping rule is not valid.</LongMessage><ErrorCode>21916500</ErrorCode><SeverityCode>Error</SeverityCode></Errors></SetShippingDiscountProfilesResponse>`, { status: 200 });
    await assert.rejects(saveShippingRule({ token: 'SECRET-TOKEN', fetchImpl }, { kind: 'promo_items', action: 'update', cost: 0, itemCount: 2 }),
      (e) => e.status === 502 && /eBay refused: The promotional shipping rule is not valid\. \(eBay error 21916500\)/.test(e.message));
    assert.ok(logged.some((l) => l.includes('21916500') && l.includes('ShippingCostXForItemCountN')));
    assert.ok(!logged.some((l) => l.includes('SECRET-TOKEN')));
  } finally { console.error = orig; }
});
