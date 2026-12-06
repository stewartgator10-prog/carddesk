// Card photo straightening: corner refinement, perspective warp with a margin, nothing recoloured.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import jpeg from 'jpeg-js';
import { refineCorners, warpCard, cropCardPhoto, validCorners, outputAspect, decodeJpeg } from '../netlify/lib/photo-crop.js';

// A dark "table" with a tilted light card (a quad) and a red stripe across the card's top third.
function scene(W = 800, H = 600, quad = { tl: [250, 110], tr: [540, 140], br: [510, 520], bl: [215, 490] }) {
  const data = new Uint8Array(W * H * 4);
  const pts = ['tl', 'tr', 'br', 'bl'].map((k) => quad[k]);
  const inside = (x, y) => {
    for (let i = 0; i < 4; i++) { const [ax, ay] = pts[i], [bx, by] = pts[(i + 1) % 4]; if ((bx - ax) * (y - ay) - (by - ay) * (x - ax) < 0) return false; }
    return true;
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4;
    let c = [40, 45, 50];
    if (inside(x, y)) {
      // position along the card's left edge -> stripe near the top
      const t = (y - quad.tl[1]) / (quad.bl[1] - quad.tl[1]);
      c = t > 0.2 && t < 0.3 ? [200, 30, 30] : [225, 215, 160];
    }
    data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = 255;
  }
  const frac = Object.fromEntries(Object.entries(quad).map(([k, [x, y]]) => [k, { x: x / W, y: y / H }]));
  return { img: { width: W, height: H, data }, frac };
}

test('corners: valid quads only', () => {
  assert.ok(validCorners({ tl: { x: 0.2, y: 0.1 }, tr: { x: 0.8, y: 0.1 }, br: { x: 0.8, y: 0.9 }, bl: { x: 0.2, y: 0.9 } }));
  assert.ok(!validCorners({ tl: { x: 0.2, y: 0.1 }, tr: { x: 0.21, y: 0.1 }, br: { x: 0.21, y: 0.11 }, bl: { x: 0.2, y: 0.11 } }));   // tiny
  assert.ok(!validCorners({ tl: { x: 0.8, y: 0.1 }, tr: { x: 0.2, y: 0.1 }, br: { x: 0.8, y: 0.9 }, bl: { x: 0.2, y: 0.9 } }));     // crossed
  assert.ok(!validCorners(null));
  assert.equal(outputAspect({ game: 'pokemon' }), 63 / 88);
  assert.equal(outputAspect({ game: 'yugioh' }), 59 / 86);
});

test('refinement moves rough AI corners onto the real card edges', () => {
  const { img, frac } = scene();
  const rough = Object.fromEntries(Object.entries(frac).map(([k, v], i) => [k, { x: v.x + (i % 2 ? 0.018 : -0.015), y: v.y + (i < 2 ? -0.02 : 0.016) }]));
  const fixed = refineCorners(img, rough);
  const err = (c) => Math.max(...Object.keys(frac).map((k) => Math.hypot((c[k].x - frac[k].x) * img.width, (c[k].y - frac[k].y) * img.height)));
  assert.ok(err(rough) > 12, `rough error ${err(rough)}`);
  assert.ok(err(fixed) < 5, `refined error ${err(fixed)} px`);
});

test('the straightened card fills the image with a thin margin of the real background; nothing is recoloured', () => {
  const { img, frac } = scene();
  const out = warpCard(img, frac, { aspect: 63 / 88, outWidth: 630 });
  const mp = Math.round(0.03 * 630);
  assert.deepEqual([out.width, out.height], [630 + 2 * mp, 880 + 2 * mp]);
  assert.deepEqual(out.card, { x: mp, y: mp, width: 630, height: 880 });
  const px = (x, y) => Array.from(out.data.slice((y * out.width + x) * 4, (y * out.width + x) * 4 + 3));
  const near = (a, b, t = 3) => a.every((v, i) => Math.abs(v - b[i]) <= t);
  // Margin: the table as photographed, not white.
  for (const [x, y] of [[1, 1], [out.width - 2, out.height - 2], [mp >> 1, out.height >> 1], [out.width >> 1, mp - 6]]) assert.ok(near(px(x, y), [40, 45, 50], 4), `background kept at ${x},${y}: ${px(x, y)}`);
  // The card: colours untouched, right up to its edges.
  assert.ok(near(px(mp + 315, mp + 600), [225, 215, 160]), 'card colour kept');
  assert.ok(near(px(mp + 315, mp + 220), [200, 30, 30]), 'stripe kept');
  assert.ok(near(px(mp + 4, mp + 700), [225, 215, 160], 12), `card reaches its own edge: ${px(mp + 4, mp + 700)}`);
  // No pure white anywhere (no fill was added).
  for (let i = 0; i < out.data.length; i += 4 * 97) assert.ok(!(out.data[i] === 255 && out.data[i + 1] === 255 && out.data[i + 2] === 255), 'no white fill');
});

// A card with a light outer border and a much darker inner frame (the artwork), on a mid-grey table:
// the inner frame line is the strongest edge, but the crop must keep the whole card.
function framedCard(W = 900, H = 700) {
  const quad = { tl: [270, 90], tr: [600, 100], br: [590, 560], bl: [262, 552] };
  const pts = ['tl', 'tr', 'br', 'bl'].map((k) => quad[k]);
  const side = (x, y, i) => { const [ax, ay] = pts[i], [bx, by] = pts[(i + 1) % 4]; return ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / Math.hypot(bx - ax, by - ay); };
  const data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const ds = [0, 1, 2, 3].map((i) => side(x, y, i));
    const inside = Math.min(...ds);
    let c = [120, 118, 112];                                   // table
    if (inside >= 0) c = inside < 22 ? [235, 205, 70] : [25, 30, 60];   // yellow border, dark artwork
    const o = (y * W + x) * 4; data.set([...c, 255], o);
  }
  const frac = Object.fromEntries(Object.entries(quad).map(([k, [x, y]]) => [k, { x: x / W, y: y / H }]));
  return { img: { width: W, height: H, data }, frac };
}

test('an inner frame line does not pull the crop inward: the whole card, corners included, stays', () => {
  const { img, frac } = framedCard();
  // The AI's guess is a little tight (inside the card by ~2% on every side).
  const c = { x: 0.5 * (frac.tl.x + frac.br.x), y: 0.5 * (frac.tl.y + frac.br.y) };
  const tight = Object.fromEntries(Object.entries(frac).map(([k, v]) => [k, { x: c.x + (v.x - c.x) * 0.95, y: c.y + (v.y - c.y) * 0.95 }]));
  const fixed = refineCorners(img, tight);
  const err = (q) => Math.max(...Object.keys(frac).map((k) => Math.hypot((q[k].x - frac[k].x) * img.width, (q[k].y - frac[k].y) * img.height)));
  assert.ok(err(fixed) < 6, `snapped to the outer edge, off by ${err(fixed).toFixed(1)} px`);

  const out = warpCard(img, fixed, { aspect: 63 / 88, outWidth: 630 });
  const { x: cx, y: cy, width: cw, height: ch } = out.card;
  const px = (x, y) => Array.from(out.data.slice((y * out.width + x) * 4, (y * out.width + x) * 4 + 3));
  const yellow = (p) => p[0] > 200 && p[1] > 170 && p[2] < 120;
  // Yellow border present along every side and close to every corner (corners not cut off).
  for (const [x, y] of [[cx + 5, cy + ch / 2], [cx + cw - 6, cy + ch / 2], [cx + cw / 2, cy + 5], [cx + cw / 2, cy + ch - 6],
    [cx + 8, cy + 8], [cx + cw - 9, cy + 8], [cx + 8, cy + ch - 9], [cx + cw - 9, cy + ch - 9]]) {
    assert.ok(yellow(px(Math.round(x), Math.round(y))), `card border at ${Math.round(x)},${Math.round(y)}: ${px(Math.round(x), Math.round(y))}`);
  }
  // The margin is the table as photographed.
  const p = px(2, Math.round(cy + ch / 2)); assert.ok(Math.abs(p[0] - 120) < 6 && Math.abs(p[1] - 118) < 6 && Math.abs(p[2] - 112) < 6, `table kept: ${p}`);
});

test('even with tight corners and no refinement (a manual crop), the margin keeps the card edge', () => {
  const { img, frac } = framedCard();
  const c = { x: 0.5 * (frac.tl.x + frac.br.x), y: 0.5 * (frac.tl.y + frac.br.y) };
  const tight = Object.fromEntries(Object.entries(frac).map(([k, v]) => [k, { x: c.x + (v.x - c.x) * 0.975, y: c.y + (v.y - c.y) * 0.975 }]));
  const out = warpCard(img, tight, { aspect: 63 / 88, outWidth: 630 });
  const { x: cx, y: cy, height: ch } = out.card;
  const px = (x, y) => Array.from(out.data.slice((y * out.width + x) * 4, (y * out.width + x) * 4 + 3));
  // The real edge lies inside the margin now; the card's yellow border is still there just outside the
  // tight rectangle, and beyond it is the table, untouched.
  const row = Math.round(cy + ch / 2);
  let sawYellow = false;
  for (let x = 0; x < cx + 6; x++) { const p = px(x, row); if (p[0] > 200 && p[1] > 170 && p[2] < 120) sawYellow = true; }
  assert.ok(sawYellow, 'card border kept in the margin');
  const t = px(1, row); assert.ok(Math.abs(t[0] - 120) < 6 && Math.abs(t[1] - 118) < 6, `table kept: ${t}`);
});

test('the whole job on a JPEG: refine, straighten, encode; bad corners are refused', () => {
  const { img, frac } = scene();
  const bytes = Buffer.from(jpeg.encode({ width: img.width, height: img.height, data: img.data }, 92).data);
  const r = cropCardPhoto(bytes, frac, { game: 'yugioh' });
  const mp = Math.round(0.03 * 1200);
  assert.equal(r.width, 1200 + 2 * mp);
  assert.equal(r.height, Math.round(1200 / (59 / 86)) + 2 * mp);
  const back = decodeJpeg(r.jpeg);
  assert.deepEqual([back.width, back.height], [r.width, r.height]);
  assert.throws(() => cropCardPhoto(bytes, { tl: { x: 0.1, y: 0.1 } }), /don't outline a card/);
});
