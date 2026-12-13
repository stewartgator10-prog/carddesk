// Straighten & crop on a sideways photo: the editor turns it so the card stands upright, the dots sit on
// the card's own corners, Turn left/right keep them there, and Apply sends the photo's own coordinates.
// node e2e/photo-orient.cjs e2e/.dist e2e/.shots e2e/fixtures/card-photo-sideways.jpg
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const [DIST, OUT, PHOTO] = process.argv.slice(2);
const srv = http.createServer((req, res) => { let p = path.join(DIST, decodeURIComponent(new URL(req.url, 'http://x').pathname)); if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) p = path.join(DIST, 'index.html'); res.writeHead(200, { 'Content-Type': p.endsWith('.js') ? 'text/javascript' : p.endsWith('.css') ? 'text/css' : p.endsWith('.woff2') ? 'font/woff2' : p.endsWith('.svg') ? 'image/svg+xml' : 'text/html' }); fs.createReadStream(p).pipe(res); }).listen(4807);
const U = '11111111-1111-1111-1111-111111111111';
// The fixture is a 1600x1200 photo with the card lying on its side, its top facing right; the AI's
// corners are named by the card's own corners.
const AI = { tl: { x: 0.75, y: 0.22 }, tr: { x: 0.755, y: 0.79 }, br: { x: 0.13, y: 0.80 }, bl: { x: 0.135, y: 0.21 } };
const db = { settings: [], api_usage: [], snap_items: [
  { user_id: U, id: 's1', status: 'ready', game: 'pokemon', confidence: 0.97, finish: 'holo', condition: 'NM', catalog_source: 'tcgdex', review_reasons: [], market_price: 4.2, photo_edits: {},
    photo_path: `${U}/b/s1.jpg`, extra_photo_paths: [], card_name: 'Fuecoco', catalog_number: '035/193', price: 0.99, title: 'Fuecoco 035/193', extraction: { card_corners: AI } },
] };
const log = [], errors = [], sent = [];
(async () => {
  const browser = await chromium.launch();
  for (const vp of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
    const page = await (await browser.newContext({ viewport: vp })).newPage();
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('dialog', (d) => { errors.push('NATIVE POP-UP'); d.dismiss(); });
    await page.route('https://mockproj.supabase.co/**', (route) => {
      const req = route.request(); const u = new URL(req.url());
      if (u.pathname.startsWith('/storage/v1/object/sign/') && req.method() === 'POST') {
        const body = JSON.parse(req.postData() || '{}');
        if (body.paths) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body.paths.map((p) => ({ path: p, signedURL: `/object/sign/snap-photos/${p}?t=1`, error: null }))) });
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ signedURL: `/object/sign/snap-photos/${u.pathname.split('/snap-photos/')[1]}?t=1` }) });
      }
      if (u.pathname.includes('/storage/v1/object/')) return route.fulfill({ status: 200, contentType: 'image/jpeg', body: fs.readFileSync(PHOTO) });
      const table = u.pathname.split('/rest/v1/')[1];
      if (table && req.method() === 'GET') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(db[table] || []) });
      return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    });
    await page.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    await page.route('**/api/snap-photos', (route) => {
      const b = JSON.parse(route.request().postData()); if (b.corners) sent.push(b.corners);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ item: { ...db.snap_items[0] } }) });
    });
    await page.addInitScript(([u]) => { localStorage.setItem('sb-mockproj-auth-token', JSON.stringify({ access_token: 'x.y.z', refresh_token: 'r', token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: u, email: 't@example.com', aud: 'authenticated', role: 'authenticated' } })); localStorage.setItem('cdp:migratedToSupabase', '1'); }, [U]);
    await page.goto('http://localhost:4807/?tab=snap');
    const strip = page.getByRole('group', { name: 'Listing photos' }).first();
    await strip.getByRole('button', { name: 'Main photo' }).waitFor({ timeout: 15000 });
    await strip.getByRole('button', { name: 'Main photo' }).click();
    await page.getByRole('button', { name: 'Straighten & crop' }).click();
    const dlg = page.getByRole('dialog', { name: 'Straighten & crop' });
    const dot = (n) => dlg.getByRole('button', { name: `Card's ${n} corner` });
    await dot('top-left').waitFor();
    const box = async () => { const b = await dlg.getByRole('img', { name: 'Original photo' }).locator('..').boundingBox(); return b; };
    const where = async () => {
      const b = await box(), out = {};
      for (const [k, n] of [['tl', 'top-left'], ['tr', 'top-right'], ['br', 'bottom-right'], ['bl', 'bottom-left']]) {
        const d = await dot(n).boundingBox(); out[k] = { x: (d.x + d.width / 2 - b.x) / b.width, y: (d.y + d.height / 2 - b.y) / b.height };
      }
      return out;
    };
    const b = await box();
    const v = await where();
    const upright = v.tl.x < v.tr.x && v.tl.y < v.bl.y && v.br.y > v.tr.y;
    log.push(`${vp.width}px: view ${Math.round(b.width)}x${Math.round(b.height)} (portrait: ${b.height > b.width}); dots on the card's corners, upright: ${upright}; tl at ${v.tl.x.toFixed(2)},${v.tl.y.toFixed(2)}`);
    await page.screenshot({ path: `${OUT}/orient-${vp.width}.png` });
    // Turn right then left: the dots come back to the same places.
    await dlg.getByRole('button', { name: 'Turn the photo right' }).click();
    const t = await box();
    log.push(`  turned right: ${Math.round(t.width)}x${Math.round(t.height)}`);
    await dlg.getByRole('button', { name: 'Turn the photo left' }).click();
    const back = await where();
    log.push(`  turned back: tl at ${back.tl.x.toFixed(2)},${back.tl.y.toFixed(2)}`);
    await dlg.getByRole('button', { name: 'Apply' }).click();
    await dlg.waitFor({ state: 'detached' });
    const c = sent[sent.length - 1];
    const err = Math.max(...['tl', 'tr', 'br', 'bl'].map((k) => Math.hypot(c[k].x - AI[k].x, c[k].y - AI[k].y)));
    log.push(`  Apply sent the photo's own corners, max difference from the AI's: ${err.toFixed(4)}`);
    log.push(`  overflow px: ${await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)}`);
    await page.close();
  }
  await browser.close(); srv.close();
  console.log(log.join('\n')); console.log('ERRORS:', errors.length ? errors.join('\n') : 'none');
})().catch(async (e) => { console.error('FAILED', e.message.split('\n')[0]); console.log(log.join('\n')); console.log('ERRORS:', errors.join('\n')); srv.close(); process.exit(1); });
