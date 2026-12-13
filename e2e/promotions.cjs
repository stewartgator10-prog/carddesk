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
  await page.route('**/api/ebay-promotions', (route) => {
    const req = route.request();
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

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: OUT + '/promo-1280.png', fullPage: true });
  log.push('desktop overflow px: ' + await overflow(page));

  console.log(log.join('\n'));
  console.log('CALLS: ' + calls.join(' | '));
  console.log('ERRORS: ' + (errors.length ? errors.join(' | ') : 'none'));
  await browser.close(); srv.close();
})().catch((e) => { console.error(e); console.log(log.join('\n')); console.log('ERRORS: ' + errors.join(' | ')); process.exit(1); });
