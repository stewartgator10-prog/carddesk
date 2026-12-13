// The Straighten & crop editor turns the photo so the card stands upright before the dots are placed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toView, toPhoto, mapCorners, uprightRotation, turnView, viewSize, KEYS } from '../netlify/lib/photo-orient.js';
import { warpCard } from '../netlify/lib/photo-crop.js';

const close = (a, b, t = 1e-9) => Math.abs(a.x - b.x) <= t && Math.abs(a.y - b.y) <= t;

test('view and photo coordinates turn back and forth exactly', () => {
  for (const r of [0, 90, 180, 270, 360, -90]) {
    for (const p of [{ x: 0.1, y: 0.2 }, { x: 0.9, y: 0.35 }, { x: 0.5, y: 0.5 }]) assert.ok(close(toPhoto(toView(p, r), r), p), `r=${r}`);
  }
  // A quarter turn clockwise: the photo's top-left corner shows at the view's top-right.
  assert.deepEqual(toView({ x: 0, y: 0 }, 90), { x: 1, y: 0 });
  assert.deepEqual(toView({ x: 0, y: 0 }, 270), { x: 0, y: 1 });
  assert.deepEqual(viewSize(1600, 1200, 90), { width: 1200, height: 1600 });
  assert.deepEqual(viewSize(1600, 1200, 180), { width: 1600, height: 1200 });
});

// The card's own corners, for a card lying in four directions in a 1600x1200 photo.
const upright = { tl: { x: 0.35, y: 0.1 }, tr: { x: 0.65, y: 0.1 }, br: { x: 0.65, y: 0.9 }, bl: { x: 0.35, y: 0.9 } };
const topRight = { tl: { x: 0.8, y: 0.2 }, tr: { x: 0.8, y: 0.8 }, br: { x: 0.2, y: 0.8 }, bl: { x: 0.2, y: 0.2 } };   // card's top faces right
const topLeft = { tl: { x: 0.2, y: 0.8 }, tr: { x: 0.2, y: 0.2 }, br: { x: 0.8, y: 0.2 }, bl: { x: 0.8, y: 0.8 } };    // card's top faces left
const upsideDown = { tl: { x: 0.65, y: 0.9 }, tr: { x: 0.35, y: 0.9 }, br: { x: 0.35, y: 0.1 }, bl: { x: 0.65, y: 0.1 } };

test('the editor picks the turn that stands the card upright, and the card\'s corners land on the matching screen corners', () => {
  for (const [corners, want] of [[upright, 0], [topRight, 270], [topLeft, 90], [upsideDown, 180]]) {
    const r = uprightRotation(corners, 1600, 1200);
    assert.equal(r, want);
    const v = mapCorners(corners, (p) => toView(p, r));
    // In the turned view the card's top-left is up and left of its bottom-right, and so on.
    assert.ok(v.tl.x < v.tr.x && v.tl.y < v.bl.y && v.br.x > v.bl.x && v.br.y > v.tr.y, `r=${r}: ${JSON.stringify(v)}`);
  }
  assert.equal(uprightRotation(null), 0);                                    // no corners known: as photographed
  assert.equal(uprightRotation({ tl: { x: 0.1 } }), 0);
});

test('turning the view keeps each dot on its screen corner and the same points in the photo', () => {
  const start = mapCorners(upright, (p) => toView(p, 0));
  const { r, corners } = turnView(start, 0, 90);
  assert.equal(r, 90);
  // Same four points in the photo...
  const before = KEYS.map((k) => toPhoto(start[k], 0)), after = KEYS.map((k) => toPhoto(corners[k], 90));
  for (const p of before) assert.ok(after.some((q) => close(p, q)));
  // ...named by where they now are on screen.
  assert.ok(corners.tl.x < corners.tr.x && corners.tl.y < corners.bl.y && corners.br.x > corners.bl.x);
  // A turn back undoes it.
  const back = turnView(corners, 90, -90);
  assert.equal(back.r, 0);
  for (const k of KEYS) assert.ok(close(back.corners[k], start[k]));
  // Four quarter turns come back to the start.
  let s = { r: 0, corners: start };
  for (let i = 0; i < 4; i++) s = turnView(s.corners, s.r, 90);
  assert.equal(s.r, 0);
  for (const k of KEYS) assert.ok(close(s.corners[k], start[k]));
});

test('a sideways card placed in the turned view comes out of the straightener upright', () => {
  // A 200x120 photo of a card lying on its side, its top (a red stripe) facing right.
  const W = 200, H = 120, data = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4;
    const inCard = x >= 40 && x < 160 && y >= 20 && y < 100;
    const c = !inCard ? [30, 30, 30] : x >= 145 ? [220, 20, 20] : [230, 230, 230];
    data.set([...c, 255], o);
  }
  const photo = { tl: { x: 160 / W, y: 20 / H }, tr: { x: 160 / W, y: 100 / H }, br: { x: 40 / W, y: 100 / H }, bl: { x: 40 / W, y: 20 / H } };
  const r = uprightRotation(photo, W, H);
  // The seller sees the card upright and the dots on its corners; Apply sends photo coordinates back.
  const view = mapCorners(photo, (p) => toView(p, r));
  const sent = mapCorners(view, (p) => toPhoto(p, r));
  const out = warpCard({ width: W, height: H, data }, sent, { aspect: 80 / 120, outWidth: 80, margin: 0 });
  const px = (x, y) => Array.from(out.data.slice((y * out.width + x) * 4, (y * out.width + x) * 4 + 3));
  assert.ok(out.height > out.width, 'portrait');
  assert.ok(px(40, 3)[0] > 200 && px(40, 3)[1] < 60, `stripe at the top: ${px(40, 3)}`);
  assert.ok(px(40, out.height - 4)[1] > 200, `plain at the bottom: ${px(40, out.height - 4)}`);
});
