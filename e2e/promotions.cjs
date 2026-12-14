// Promotions in the Repricer: tick listings, Promote at an ad rate, Stop promoting, Start sale,
// End sale. Every change asks first (in-page) and nothing is sent before the yes.
// eBay is never called (every /api/* is mocked).
//   node e2e/promotions.cjs e2e/.dist e2e/.shots
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const [DIST, OUT] = process.argv.slice(2);
const srv = http.createServer((req, res) => { let p = path.join(DIST, decodeURIComponent(new URL(req.url, 'http://x').pathname)); if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) p = path.join(DIST, 'index.html'); res.writeHead(200, { 'Content-Type': p.endsWith('.js') ? 'text/javascript' : p.endsWith('.css') ? 'text/css' : p.endsWith('.svg') ? 'image/svg+xml' : 'text/html' }); fs.createReadStream(p).pipe(res); }).listen(4831);
const U = '11111111-1111-1111-1111-111111111111';
const L = (id, title, price, over = {}) => ({ itemId: id, sku: null, title, price, quantity: 1, watchers: 2, listingType: 'FixedPriceItem', startTime: '2026-11-01', bestOffer: false, promoRate: null, sale: null, ...over });
const listings = [
  L('101', 'Charizard ex 199/165 Pokemon 151 SIR NM', 120),
  L('102', 'Mew ex 151/165 Pokemon 151 Holo NM', 9.5, { promoRate: 3 }),
  L('103', 'Pikachu ex 132/106 Surging Sparks NM', 260),
];
let sales = [];
let refuseShip = false;
let applyCount = 0;
let shipRules = { combine_days: 7, flat: [{ id: 'F1', name: 'Extra cards ship free', kind: 'each_extra_ships_for', amount: 0, summary: 'Each extra card ships free' }], calculated: [{ id: 'C1', name: 'One package', kind: 'combine_weight', summary: 'Weighed as one package (buyer pays shipping once)' }], promo: null };
const envIds = Array.from({ length: 30 }, (_, i) => String(500 + i));
const shipGroups = [
  { key: 'policy:275074476018', policy_id: '275074476018', name: 'Calculated: US_eBayStandardEnvelope , 3 busine', shipping: 'calculated', count: 30, min_price: 0.99, max_price: 19.99, item_ids: envIds, using: { unknown: 30 }, checked: 6, promo_on: 6, rule_on: 0 },
  { key: 'policy:274881268018', policy_id: '274881268018', name: 'Calculated: USPSParcel , 3 business days', shipping: 'calculated', count: 17, min_price: 6.49, max_price: 73.89, item_ids: ['900'], using: { unknown: 17 } },
];
let promos = [
  { id: 'P1', name: 'Spend $50 holiday', type: 'ORDER_DISCOUNT', type_label: 'Order discount', status: 'RUNNING', starts_at: '2026-12-10T00:00:00Z', ends_at: '2026-12-30T00:00:00Z', coupon_code: null, made_in_carddesk: true, summary: 'Order discount: 10% off the order when they spend $50+. On all your listings.' },
  { id: 'C2', name: 'Seller Hub coupon', type: 'CODED_COUPON', type_label: 'Coupon', status: 'SCHEDULED', starts_at: '2026-12-20T00:00:00Z', ends_at: '2026-12-31T00:00:00Z', coupon_code: 'HUBSAVE15', made_in_carddesk: false, summary: null, tagline: '15% off $25+' },
];
const log = [], errors = [], calls = [];
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

(async () => {
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('dialog', (d) => { errors.push('NATIVE POP-UP'); d.dismiss(); });
  page.on('request', (r) => { if (/api\.ebay\.com|ebay\.com\/ws/.test(r.url())) errors.push('REAL EBAY CALL ' + r.url()); });
  await page.route('https://mockproj.supabase.co/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.route('**/api/billing', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: false }) }));
  await page.route('**/api/seller-listings', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ demo: false, listings }) }));
  await page.route(/\/api\/ebay-promotions(\?.*)?$/, (route) => {
    const req = route.request();
    const view = new URL(req.url()).searchParams.get('view');
    if (req.method() === 'GET' && view === 'promotions') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ demo: false, promotions: promos }) });
    if (req.method() === 'GET' && view === 'watchers') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ demo: false, count: 3, listings: [
      { item_id: '103', title: 'Pikachu ex 132/106 Surging Sparks NM', price: 260, watchers: 14, buy_it_now: true, on_sale: null, last_offer: null },
      { item_id: '101', title: 'Charizard ex 199/165 Pokemon 151 SIR NM', price: 120, watchers: 5, buy_it_now: true, on_sale: null, last_offer: { pct: 10, price: 108, buyers: 3, sent_at: new Date(Date.now() - 5 * 3600000).toISOString(), open: true } },
      { item_id: '102', title: 'Mew ex 151/165 Pokemon 151 Holo NM', price: 9.5, watchers: 2, buy_it_now: true, on_sale: null, last_offer: null },
    ] }) });
    if (req.method() === 'GET' && view === 'results') { calls.push('results ' + new URL(req.url()).searchParams.get('days')); return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ demo: false, days: 30, sales: 9, revenue: 412.5, promoted_share: 61, orders_synced_at: new Date().toISOString(), offers_sent: { listings: 3, buyers: 7 },
      groups: [
        { key: 'promo:P1', label: '15% off sale', kind: 'discount', sales: 3, items: 3, revenue: 140, discount: 24.7, ad_fees: 0, avg_sale: 46.67 },
        { key: 'watcher_offers', label: 'Offer to watchers', kind: 'offer', sales: 2, items: 2, revenue: 92, discount: 0, ad_fees: 0, avg_sale: 46 },
        { key: 'ads', label: 'Promoted Listings', kind: 'ads', sales: 1, items: 1, revenue: 20, discount: 0, ad_fees: 1.2, avg_sale: 20 },
        { key: 'none', label: 'No promotion', kind: 'none', sales: 3, items: 3, revenue: 160.5, discount: 0, ad_fees: 0, avg_sale: 53.5 }],
      ebay: { promotions: [{ id: 'P1', type: 'MARKDOWN_SALE', sales: 140, total_sales: 412.5, orders: 3, items: 3, discount: 24.7, lift_pct: 18 }] } }) }); }
    if (req.method() === 'GET' && view === 'shipping') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ demo: false, rules: shipRules, groups: shipGroups, max_per_call: 25 }) });
    if (req.method() === 'GET') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ demo: false, sales }) });
    const b = JSON.parse(req.postData()); calls.push(`${b.action} ${(b.itemIds || []).join(',')}${b.rate ? ' @' + b.rate : ''}${b.pct ? ' ' + b.pct + '%x' + b.days : ''}${b.saleId ? ' ' + b.saleId : ''}`);
    const ok = (b.itemIds || []).map((id) => ({ item_id: id, ok: true }));
    if (b.action === 'promote') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ changed: ok.length, rate: b.rate, results: ok }) });
    if (b.action === 'unpromote') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ changed: ok.length, results: ok }) });
    if (b.action === 'start_sale') {
      const s = { id: 'P1', pct: b.pct, listings: ok.length, item_ids: b.itemIds, starts_at: new Date(Date.now() + 120000).toISOString(), ends_at: new Date(Date.now() + b.days * 86400000).toISOString(), status: 'scheduled' };
      sales = [s];
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ started: true, sale: { id: 'P1', pct: b.pct, starts_at: s.starts_at, ends_at: s.ends_at }, results: ok }) });
    }
    if (b.action === 'create_promotion') {
      const sp = b.spec; calls.push(`create_promotion${b.preview ? '(preview)' : ''} ${sp.kind} ${JSON.stringify(sp.off)} ${JSON.stringify(sp.min)} target=${sp.target.type}${sp.target.excludeOver ? ' over' + sp.target.excludeOver : ''}${sp.code ? ' code=' + sp.code + (sp.public ? ' public' : ' private') : ''}`);
      const summary = sp.kind === 'coupon' ? `Coupon: code ${sp.code}: 15% off when they spend $25+; private (you share the code); stops after $500 in discounts. On all your listings.` : 'Order discount: 10% off the order when they spend $50+. On all your listings except 12 listings. Runs 15 Dec 2026 12:00 to 22 Dec 2026 12:00 UTC.';
      if (b.preview) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ preview: true, summary, refused: [] }) });
      promos = [{ id: 'N' + promos.length, name: 'New', type: sp.kind === 'coupon' ? 'CODED_COUPON' : 'ORDER_DISCOUNT', type_label: 'x', status: 'SCHEDULED', starts_at: sp.startsAt, ends_at: sp.endsAt, coupon_code: sp.code || null, made_in_carddesk: true, summary }, ...promos];
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ created: true, id: 'N1', summary }) });
    }
    if (b.action === 'change_promotion') { calls.push(`change_promotion ${b.id} ${b.do}`); promos = promos.map((p) => (p.id === b.id ? { ...p, status: b.do === 'pause' ? 'PAUSED' : p.status } : p)); return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) }); }
    if (b.action === 'send_offers') { calls.push('send_offers ' + b.offers.map((o) => o.itemId + (o.pct ? '@' + o.pct + '%' : '=$' + o.price)).join(',') + ' msg:' + !!b.message); return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sent: b.offers.length, buyers: 4, results: b.offers.map((o) => ({ item_id: o.itemId, ok: true, buyers: 2 })) }) }); }
    if (b.action === 'save_shipping_rule') {
      const r = b.rule; calls.push(`save_shipping_rule${b.preview ? '(preview)' : ''} ${JSON.stringify(r)}`);
      const summary = r.combineDays !== undefined ? `Buyers have ${r.combineDays} days to combine purchases into one payment.` : r.kind === 'promo_items' ? `Free shipping when the buyer buys ${r.itemCount}+ cards` : 'Shipping rule';
      if (b.preview) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ preview: true, summary }) });
      if (refuseShip) return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'eBay refused: The promotional shipping rule is not valid. (eBay error 21916500)' }) });
      if (r.kind === 'promo_items') shipRules = { ...shipRules, promo: { kind: 'promo_items', cost: 0, itemCount: r.itemCount, summary } };
      if (r.combineDays !== undefined) shipRules = { ...shipRules, combine_days: r.combineDays };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ saved: true, summary, rules: shipRules }) });
    }
    if (b.action === 'apply_shipping_rules') {
      calls.push(`apply_shipping_rules n=${b.itemIds.length} calc=${b.calcRuleId} promo=${b.promo}`);
      applyCount += 1;
      if (applyCount === 2) return route.fulfill({ status: 504, contentType: 'text/plain', body: 'timeout' });   // retried once by the screen
      const batch = b.itemIds.slice(0, 25);
      const skip = { '503': ['changed', 'eBay shows a different shipping policy after the change: "Envelope" → "Copy of Envelope". Check it on eBay.'], '507': ['video', "eBay won't accept any change to this listing because its video isn't owned by your eBay account (eBay error 21920299). Remove or replace the video in Seller Hub, then try again."], '526': ['ended', 'This listing has ended on eBay.'] };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        changed: batch.filter((id) => !skip[id]).length,
        changed_listings: batch.filter((id) => !skip[id]).map((id) => ({ item_id: id, title: 'Envelope card ' + id })),
        skipped: batch.filter((id) => skip[id]).map((id) => ({ item_id: id, title: 'Envelope card ' + id, reason: skip[id][0], error: skip[id][1] })),
        remaining: b.itemIds.slice(25), not_tried: [] }) });
    }
    if (b.action === 'end_sale') { sales = []; return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ended: true, ends_at: new Date().toISOString() }) }); }
    return route.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"?"}' });
  });
  await page.addInitScript(([u]) => { localStorage.setItem('sb-mockproj-auth-token', JSON.stringify({ access_token: 'x.y.z', refresh_token: 'r', token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: u, email: 't@example.com', aud: 'authenticated', role: 'authenticated' } })); localStorage.setItem('cdp:migratedToSupabase', '1'); }, [U]);

  await page.goto('http://localhost:4831/?tab=repricer');
  const panel = page.getByLabel('Promotions');
  await panel.waitFor({ timeout: 15000 });
  await page.getByText('Ad 3%').waitFor();
  log.push('overflow on load px: ' + await overflow(page));
  log.push('badge on promoted row: ' + await page.getByText('Ad 3%').count());
  log.push('buttons off with nothing ticked: ' + await panel.getByRole('button', { name: 'Promote' }).isDisabled());
  // Tick two listings
  const box = (title) => page.locator('.grid-row', { hasText: title }).locator('input[type=checkbox]');
  await box('Charizard ex').check(); await box('Pikachu ex').check();
  log.push('panel: ' + (await panel.innerText()).replace(/\s+/g, ' ').slice(0, 120));
  await panel.getByLabel('Ad rate %').fill('6');
  await panel.getByRole('button', { name: 'Promote' }).click();
  let dlg = page.getByRole('alertdialog');
  log.push('promote asks: ' + (await dlg.innerText()).replace(/\s+/g, ' ').slice(0, 220));
  log.push('sent before yes: ' + calls.length);
  await page.screenshot({ path: OUT + '/promo-confirm.png' });
  await dlg.getByRole('button', { name: 'Promote 2' }).click();
  await page.getByText(/2 listings promoted at 6%/).waitFor();
  log.push('after: ' + calls[calls.length - 1] + ' | badges ' + await page.getByText('Ad 6%').count());

  await panel.getByRole('button', { name: 'Stop promoting' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Stop promoting' }).click();
  await page.getByText(/no longer promoted/).waitFor();
  log.push('stop: ' + calls[calls.length - 1] + ' | badges ' + await page.getByText('Ad 6%').count());

  await panel.getByLabel('Sale % off').fill('20');
  await panel.getByLabel('Days').fill('5');
  await panel.getByRole('button', { name: 'Start sale' }).click();
  dlg = page.getByRole('alertdialog');
  log.push('sale asks: ' + (await dlg.innerText()).replace(/\s+/g, ' ').slice(0, 300));
  await page.screenshot({ path: OUT + '/promo-sale-confirm.png' });
  await dlg.getByRole('button', { name: 'Start 20% off sale' }).click();
  await page.getByText(/on sale at 20% off/).waitFor();
  log.push('sale: ' + calls[calls.length - 1] + ' | badges ' + await page.getByText(/^Sale 20%/).count());
  await panel.getByText(/starts/).waitFor();
  log.push('sale row: ' + (await panel.getByText(/20% off/).first().locator('..').innerText()).replace(/\s+/g, ' '));
  await page.screenshot({ path: OUT + '/promo-390.png', fullPage: true });
  log.push('overflow px: ' + await overflow(page));
  log.push('wide: ' + await page.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => !(e instanceof SVGElement) && e.getBoundingClientRect().right > innerWidth + 1 && !(() => { for (let a = e.parentElement; a && a !== document.body; a = a.parentElement) { if (getComputedStyle(a).overflowX !== 'visible') return true; } return false; })()).slice(0, 6).map((e) => e.tagName + '.' + e.className + ' ' + Math.round(e.getBoundingClientRect().right)).join(' ; ')));

  // Repricing a card on sale warns in the review.
  await page.locator('.grid-row', { hasText: 'Charizard ex' }).locator('input[type=number]').fill('110');
  await page.getByRole('button', { name: /REVIEW 1 CHANGE/ }).click();
  log.push('review warns: ' + await page.getByText(/takes it out of the sale/).count());
  await page.getByRole('button', { name: 'Back', exact: true }).click();

  await panel.getByRole('button', { name: 'End sale' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'End sale' }).click();
  await page.getByText(/Sale cancelled/).waitFor();
  log.push('end: ' + calls[calls.length - 1] + ' | badges ' + await page.getByText(/^Sale 20%/).count());

  // ---- Discounts & coupons (builder) ----
  await panel.getByRole('tab', { name: 'Discounts & coupons' }).click();
  const plist = panel.getByRole('list', { name: 'Your promotions' });
  await plist.getByText('Seller Hub coupon').waitFor();
  log.push('promotions: ' + (await plist.getByRole('listitem').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').slice(0, 110)).join(' || '));
  await plist.getByRole('listitem').filter({ hasText: 'Spend $50 holiday' }).getByRole('button', { name: 'Pause' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Pause' }).click();
  await page.getByText(/^Paused: Spend \$50 holiday/).waitFor();
  log.push('pause: ' + calls[calls.length - 1] + ' | resume button ' + await plist.getByRole('button', { name: 'Resume' }).count());
  await panel.getByRole('button', { name: 'New promotion' }).click();
  const form = panel.getByRole('form', { name: 'New promotion' });
  await form.getByLabel('Leave out cards over $').fill('20');
  await page.screenshot({ path: OUT + '/promo-builder-390.png', fullPage: true });
  log.push('builder overflow px: ' + await overflow(page));
  await form.getByRole('button', { name: 'Review and create' }).click();
  dlg = page.getByRole('alertdialog');
  log.push('builder asks: ' + (await dlg.innerText()).replace(/\s+/g, ' ').slice(0, 260));
  log.push('created before yes: ' + calls.filter((c) => /^create_promotion (order|coupon)/.test(c)).length);
  await page.screenshot({ path: OUT + '/promo-builder-confirm.png' });
  await dlg.getByRole('button', { name: 'Create promotion' }).click();
  await page.getByText(/^Promotion created/).waitFor();
  log.push('create: ' + calls.filter((c) => c.startsWith('create_promotion')).join(' >> '));
  // A private coupon
  await panel.getByRole('button', { name: 'New promotion' }).click();
  await form.getByText('Coupon', { exact: true }).click();
  await form.getByLabel('Coupon code').fill('jaxsave15');
  await form.getByLabel('Show the code on my listings').uncheck();
  await form.getByLabel('Percent').fill('15');
  await form.getByLabel('Amount').selectOption('25');
  await form.getByRole('button', { name: 'Review and create' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Create promotion' }).click();
  await page.getByText(/^Promotion created/).waitFor();
  log.push('coupon: ' + calls[calls.length - 1]);
  log.push('list now: ' + await plist.getByRole('listitem').count());

  // ---- Offers to watchers ----
  await panel.getByRole('tab', { name: 'Offers to watchers' }).click();
  await panel.getByRole('button', { name: 'Find watched listings' }).click();
  const wl = panel.getByRole('list', { name: 'Watched listings' });
  await wl.waitFor();
  log.push('watched: ' + (await wl.getByRole('listitem').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').slice(0, 90)).join(' || '));
  log.push('ticked (open offer starts unticked): ' + (await wl.locator('input[type=checkbox]:checked').count()));
  await panel.getByLabel('Offer price for Mew ex 151/165 Pokemon 151 Holo NM').fill('8.50');
  await panel.getByRole('button', { name: /^Send 2 offers/ }).click();
  dlg = page.getByRole('alertdialog');
  log.push('offer asks: ' + (await dlg.innerText()).replace(/\s+/g, ' ').slice(0, 320));
  log.push('sent before yes: ' + calls.filter((c) => c.startsWith('send_offers')).length);
  await page.screenshot({ path: OUT + '/promo-offer-confirm.png' });
  await dlg.getByRole('button', { name: 'Send 2 offers' }).click();
  await page.getByText(/Offers sent on 2 listings/).waitFor();
  log.push('offers: ' + calls[calls.length - 1]);
  await panel.scrollIntoViewIfNeeded();
  await page.screenshot({ path: OUT + '/promo-watchers-390.png', fullPage: true });
  log.push('watchers overflow px: ' + await overflow(page));

  // ---- Combined shipping ----
  await panel.getByRole('tab', { name: 'Combined shipping' }).click();
  const rulesBox = panel.getByRole('region', { name: 'Your shipping rules' });
  await rulesBox.getByText('Extra cards ship free').waitFor();
  log.push('ship rules: ' + (await rulesBox.innerText()).replace(/\s+/g, ' ').slice(0, 200));
  await rulesBox.getByRole('button', { name: 'Add a rule' }).click();
  await rulesBox.getByText('Free (or $X) shipping when the buyer buys N+ cards').click();
  await rulesBox.getByLabel('When they buy (cards)').fill('3');
  await page.screenshot({ path: OUT + '/promo-shipping-390.png', fullPage: true });
  log.push('shipping overflow px: ' + await overflow(page));
  await rulesBox.getByRole('button', { name: 'Save rule' }).click();
  dlg = page.getByRole('alertdialog');
  log.push('rule asks: ' + (await dlg.innerText()).replace(/\s+/g, ' ').slice(0, 220));
  log.push('saved before yes: ' + calls.filter((c) => /^save_shipping_rule \{/.test(c)).length);
  await dlg.getByRole('button', { name: 'Save rule' }).click();
  await page.getByText(/^Saved\. Free shipping/).waitFor();
  log.push('promo rule shown: ' + await rulesBox.getByText('Free shipping when the buyer buys 3+ cards').count());
  // eBay refuses: the reason shows right by the button and stays.
  refuseShip = true;
  await rulesBox.getByRole('button', { name: 'Add a rule' }).click();
  await rulesBox.getByText('Free (or $X) shipping when the buyer buys N+ cards').click();
  await rulesBox.getByLabel('When they buy (cards)').fill('2');
  await rulesBox.getByRole('button', { name: 'Save rule' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Save rule' }).click();
  const shipAlert = rulesBox.getByRole('alert');
  await shipAlert.waitFor();
  await page.waitForTimeout(6500);
  log.push('refusal inline after 6.5s: ' + (await shipAlert.innerText()) + ' | in view: ' + await shipAlert.evaluate((e) => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }) + ' | form still open: ' + await rulesBox.getByRole('button', { name: 'Save rule' }).count());
  await page.screenshot({ path: OUT + '/promo-shipping-refused-390.png' });
  await rulesBox.getByRole('button', { name: 'Delete promotional rule' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
  await page.waitForTimeout(300);
  log.push('delete refusal: ' + (await rulesBox.getByRole('alert').innerText()));
  await rulesBox.getByRole('button', { name: 'Cancel' }).click();
  refuseShip = false;
  const useBox = panel.getByRole('region', { name: 'Which listings use them' });
  await useBox.getByText('Calculated: US_eBayStandardEnvelope', { exact: false }).click();
  await useBox.getByLabel('Calculated-shipping listings', { exact: true }).selectOption('C1');
  await useBox.getByLabel('Promotional rule', { exact: true }).selectOption('on');
  await useBox.getByRole('button', { name: 'Apply to 30 listings' }).click();
  dlg = page.getByRole('alertdialog');
  log.push('apply asks: ' + (await dlg.innerText()).replace(/\s+/g, ' ').slice(0, 300));
  log.push('applied before yes: ' + calls.filter((c) => c.startsWith('apply_shipping_rules')).length);
  await page.screenshot({ path: OUT + '/promo-shipping-confirm.png' });
  await dlg.getByRole('button', { name: 'Apply to 30 listings' }).click();
  await useBox.getByRole('status').waitFor({ timeout: 15000 });
  log.push('apply result: ' + (await useBox.getByRole('status').innerText()).replace(/\s+/g, ' ').slice(0, 400) + ' | ' + calls.filter((c) => c.startsWith('apply_shipping_rules')).join(' >> '));
  log.push('skipped list items: ' + await useBox.getByRole('list', { name: 'Skipped listings' }).getByRole('listitem').count());
  log.push('coverage shown: ' + await useBox.getByText('Confirmed on eBay: promotional rule on 6 of 30').count());
  await panel.scrollIntoViewIfNeeded();
  await page.screenshot({ path: OUT + '/promo-shipping-done-390.png', fullPage: true });
  log.push('shipping overflow after px: ' + await overflow(page));

  // ---- Results ----
  await panel.getByRole('tab', { name: 'Results' }).click();
  const res = panel.getByRole('table', { name: 'Sales by promotion' });
  await res.waitFor();
  log.push('results rows: ' + (await res.getByRole('rowheader').allInnerTexts()).join(' | '));
  log.push('results summary: ' + (await panel.getByText(/came with a promotion/).innerText()));
  log.push('ebay lift: ' + await panel.getByText('sales lift 18%').count());
  await panel.getByLabel('Period').selectOption('90');
  await page.waitForTimeout(300);
  log.push('period refetch: ' + calls.filter((c) => c.startsWith('results')).join(','));
  await panel.scrollIntoViewIfNeeded();
  await page.screenshot({ path: OUT + '/promo-results-390.png', fullPage: true });
  log.push('results overflow px: ' + await overflow(page));
  await panel.getByRole('tab', { name: 'Promote & sales' }).click();

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: OUT + '/promo-1280.png', fullPage: true });
  log.push('desktop overflow px: ' + await overflow(page));

  console.log(log.join('\n'));
  console.log('CALLS: ' + calls.join(' | '));
  console.log('ERRORS: ' + (errors.length ? errors.join(' | ') : 'none'));
  await browser.close(); srv.close();
})().catch((e) => { console.error(e); console.log(log.join('\n')); console.log('ERRORS: ' + errors.join(' | ')); process.exit(1); });
