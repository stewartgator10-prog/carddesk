// netlify/lib/photo-crop.js
// Turns a phone photo of a card into a listing photo: the card straightened and filling the frame,
// with clean white around it. Only geometry and the background change: no colour, sharpness or any
// other change to how the card itself looks.
//
//   corners  the card's four corners as fractions of the photo: { tl, tr, br, bl } each { x, y }
//   refine   nudges AI-estimated corners onto the card's real OUTER edges. Cards have strong lines
//            inside them too (the border meeting the artwork), so when several lines are nearly as
//            strong, the outermost one wins.
//   warp     maps the card onto an upright rectangle with a small margin all round (perspective
//            transform, bilinear), so a slightly-off edge never cuts the card or its corners.
//   whiten   the margin and the rounded corners are filled with white from the outside in, stopping
//            at the card's edge; the fill can reach at most a sliver past the detected edge.
import jpeg from 'jpeg-js';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export function decodeJpeg(bytes) {
  const img = jpeg.decode(Buffer.from(bytes), { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 256 });
  return { width: img.width, height: img.height, data: img.data };
}
export const encodeJpeg = (img, quality = 90) => Buffer.from(jpeg.encode({ width: img.width, height: img.height, data: img.data }, quality).data);

// Card proportions: 63 x 88 mm for most games, 59 x 86 mm for Yu-Gi-Oh!. Slabs keep their own shape.
export function outputAspect({ game, graded, corners, width, height }) {
  if (graded && corners) {
    const p = toPixels(corners, width, height);
    const w = (dist(p.tl, p.tr) + dist(p.bl, p.br)) / 2, h = (dist(p.tl, p.bl) + dist(p.tr, p.br)) / 2;
    return clamp(w / h, 0.45, 1);
  }
  return game === 'yugioh' ? 59 / 86 : 63 / 88;
}

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const toPixels = (c, w, h) => Object.fromEntries(['tl', 'tr', 'br', 'bl'].map((k) => [k, { x: c[k].x * w, y: c[k].y * h }]));

export function validCorners(c) {
  if (!c || typeof c !== 'object') return false;
  const ks = ['tl', 'tr', 'br', 'bl'];
  if (!ks.every((k) => c[k] && Number.isFinite(c[k].x) && Number.isFinite(c[k].y) && c[k].x >= -0.05 && c[k].x <= 1.05 && c[k].y >= -0.05 && c[k].y <= 1.05)) return false;
  // A real card covers a decent part of the photo and its corners go round in order (no crossed shape).
  const p = ks.map((k) => c[k]);
  let area = 0;
  for (let i = 0; i < 4; i++) area += p[i].x * p[(i + 1) % 4].y - p[(i + 1) % 4].x * p[i].y;
  return area / 2 > 0.04;
}

// Grayscale at full size for the edge search.
function gray(img) {
  const g = new Float32Array(img.width * img.height);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = 0.299 * img.data[j] + 0.587 * img.data[j + 1] + 0.114 * img.data[j + 2];
  return g;
}
const sample = (g, w, h, x, y) => {
  const xi = clamp(Math.round(x), 0, w - 1), yi = clamp(Math.round(y), 0, h - 1);
  return g[yi * w + xi];
};

// For each side, try lines near the estimate (shifted and slightly tilted) and keep the one with the
// strongest, most consistent brightness step across it. The corners are where the four lines meet.
export function refineCorners(img, corners, { search = 0.035, steps = 14, tilts = 5, outerBias = 0.35 } = {}) {
  const { width: w, height: h } = img;
  const g = gray(img);
  const p = toPixels(corners, w, h);
  const center = { x: (p.tl.x + p.tr.x + p.br.x + p.bl.x) / 4, y: (p.tl.y + p.tr.y + p.br.y + p.bl.y) / 4 };
  const reach = search * Math.max(w, h);
  const sides = [['tl', 'tr'], ['tr', 'br'], ['br', 'bl'], ['bl', 'tl']];
  const lines = sides.map(([a, b]) => {
    const A = p[a], B = p[b];
    const len = dist(A, B) || 1;
    const dir = { x: (B.x - A.x) / len, y: (B.y - A.y) / len };
    let nrm = { x: -dir.y, y: dir.x };
    const mid = { x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 };
    if ((center.x - mid.x) * nrm.x + (center.y - mid.y) * nrm.y < 0) nrm = { x: -nrm.x, y: -nrm.y };   // normal points into the card
    const cands = [];
    for (let t = -tilts; t <= tilts; t++) {
      const tilt = (t / tilts) * reach * 0.5;
      for (let s = -steps; s <= steps; s++) {
        const off = (s / steps) * reach;
        const a = { x: A.x + nrm.x * (off - tilt), y: A.y + nrm.y * (off - tilt) };
        const b = { x: B.x + nrm.x * (off + tilt), y: B.y + nrm.y * (off + tilt) };
        const steps_ = [];
        for (let k = 0.08; k <= 0.92; k += 0.02) {              // skip the rounded corners
          const x = a.x + (b.x - a.x) * k, y = a.y + (b.y - a.y) * k;
          const inside = sample(g, w, h, x + nrm.x * 3, y + nrm.y * 3), outside = sample(g, w, h, x - nrm.x * 3, y - nrm.y * 3);
          steps_.push(Math.abs(inside - outside));
        }
        const score = steps_.reduce((t, v) => t + v, 0) / steps_.length;
        // How evenly the step runs along the line: a real edge is a step all the way along; a slanted
        // line that only clips the edge has a step on part of it.
        const steady = steps_.filter((v) => v >= score * 0.5).length / steps_.length;
        cands.push({ score, steady, off, A: a, B: b });
      }
    }
    // The card's outer edge is the outermost clear line. Inner lines (the border meeting the artwork)
    // are often twice as strong as the card's edge against the table, so any line at least a third as
    // strong as the strongest counts. A line found a little outside the card is harmless (the margin
    // is whitened); one inside the card would cut it.
    const top = Math.max(...cands.map((c) => c.score));
    if (!(top > 6)) return { A, B };                        // no clear edge: keep the AI's line
    const strong = cands.filter((c) => c.score >= top * outerBias && c.steady >= 0.85);
    if (!strong.length) return cands.reduce((x, y) => (y.score > x.score ? y : x));
    strong.sort((x, y) => x.off - y.off || y.score - x.score);   // most negative offset = furthest out
    return strong[0];
  });
  const meet = (l1, l2) => {
    const x1 = l1.A.x, y1 = l1.A.y, x2 = l1.B.x, y2 = l1.B.y, x3 = l2.A.x, y3 = l2.A.y, x4 = l2.B.x, y4 = l2.B.y;
    const d = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
    if (Math.abs(d) < 1e-6) return null;
    const t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / d;
    return { x: x1 + t * (x2 - x1), y: y1 + t * (y2 - y1) };
  };
  const out = { tl: meet(lines[3], lines[0]), tr: meet(lines[0], lines[1]), br: meet(lines[1], lines[2]), bl: meet(lines[2], lines[3]) };
  if (Object.values(out).some((v) => !v)) return corners;
  const frac = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { x: v.x / w, y: v.y / h }]));
  // Never wander far from the estimate.
  const moved = Math.max(...['tl', 'tr', 'br', 'bl'].map((k) => Math.hypot(frac[k].x - corners[k].x, frac[k].y - corners[k].y)));
  return moved > search * 2.5 || !validCorners(frac) ? corners : frac;
}

// Perspective transform from the unit square to the quad (standard square-to-quad homography).
function squareToQuad(q) {
  const [x0, y0, x1, y1, x2, y2, x3, y3] = [q.tl.x, q.tl.y, q.tr.x, q.tr.y, q.br.x, q.br.y, q.bl.x, q.bl.y];
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3;
  const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
  let a13 = 0, a23 = 0;
  if (dx3 !== 0 || dy3 !== 0) {
    const den = dx1 * dy2 - dx2 * dy1;
    a13 = (dx3 * dy2 - dx2 * dy3) / den;
    a23 = (dx1 * dy3 - dx3 * dy1) / den;
  }
  return { a11: x1 - x0 + a13 * x1, a21: x3 - x0 + a23 * x3, a31: x0, a12: y1 - y0 + a13 * y1, a22: y3 - y0 + a23 * y3, a32: y0, a13, a23 };
}

// Straightens the card into an upright image with a `margin` (fraction of the card's width) on every
// side, then turns everything that isn't card white. outWidth is the card's own width in pixels.
export function warpCard(img, corners, { aspect = 63 / 88, outWidth = 1200, margin = 0.03, whiten = true, inset = 0.012 } = {}) {
  const cw = Math.round(outWidth), ch = Math.round(outWidth / aspect);
  const mp = Math.round(margin * cw);
  const W = cw + 2 * mp, H = ch + 2 * mp;
  const m = squareToQuad(toPixels(corners, img.width, img.height));
  const out = new Uint8Array(W * H * 4);
  const sw = img.width, sh = img.height, src = img.data;
  for (let y = 0; y < H; y++) {
    const v = (y - mp + 0.5) / ch;
    for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      const u = (x - mp + 0.5) / cw;
      const z = m.a13 * u + m.a23 * v + 1;
      const sx = (m.a11 * u + m.a21 * v + m.a31) / z - 0.5, sy = (m.a12 * u + m.a22 * v + m.a32) / z - 0.5;
      out[o + 3] = 255;
      if (sx < -1 || sy < -1 || sx > sw || sy > sh) { out[o] = out[o + 1] = out[o + 2] = 255; continue; }   // beyond the photo
      const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
      const xa = clamp(x0, 0, sw - 1), xb = clamp(x0 + 1, 0, sw - 1), ya = clamp(y0, 0, sh - 1), yb = clamp(y0 + 1, 0, sh - 1);
      for (let c = 0; c < 3; c++) {
        const p00 = src[(ya * sw + xa) * 4 + c], p10 = src[(ya * sw + xb) * 4 + c], p01 = src[(yb * sw + xa) * 4 + c], p11 = src[(yb * sw + xb) * 4 + c];
        out[o + c] = (p00 * (1 - fx) + p10 * fx) * (1 - fy) + (p01 * (1 - fx) + p11 * fx) * fy;
      }
    }
  }
  const res = { width: W, height: H, data: out, card: { x: mp, y: mp, width: cw, height: ch } };
  if (whiten) whitenBackground(res, { inset: Math.round(inset * cw) });
  return res;
}

// Fills the background around the card with white. Starting from the image border, it spreads over
// pixels that look like the background next to them and stops at the card's edge (a clear change in
// colour). It may only enter the card rectangle by `inset` pixels, enough to clean up the rounded
// corners and a slightly generous edge, never enough to eat into the card itself.
export function whitenBackground(img, { inset = 14, step = 26, spread = 70 } = {}) {
  const { width: W, height: H, data: d, card } = img;
  const allowed = (x, y) => x < card.x + inset || y < card.y + inset || x >= card.x + card.width - inset || y >= card.y + card.height - inset;
  // Background reference: the median colour of the outermost ring of pixels.
  const ring = [];
  for (let x = 0; x < W; x += 2) { ring.push(0 * W + x, (H - 1) * W + x); }
  for (let y = 0; y < H; y += 2) { ring.push(y * W, y * W + W - 1); }
  const med = [0, 1, 2].map((c) => { const v = ring.map((i) => d[i * 4 + c]).sort((a, b) => a - b); return v[v.length >> 1]; });
  const diff = (i, j) => Math.abs(d[i * 4] - d[j * 4]) + Math.abs(d[i * 4 + 1] - d[j * 4 + 1]) + Math.abs(d[i * 4 + 2] - d[j * 4 + 2]);
  const toRef = (i) => Math.abs(d[i * 4] - med[0]) + Math.abs(d[i * 4 + 1] - med[1]) + Math.abs(d[i * 4 + 2] - med[2]);
  const seen = new Uint8Array(W * H);
  const q = new Int32Array(W * H);
  let head = 0, tail = 0;
  const push = (i) => { if (!seen[i]) { seen[i] = 1; q[tail++] = i; } };
  // Seed: every border pixel (they are all outside the card thanks to the margin).
  for (let x = 0; x < W; x++) { push(x); push((H - 1) * W + x); }
  for (let y = 0; y < H; y++) { push(y * W); push(y * W + W - 1); }
  const fill = new Uint8Array(W * H);
  while (head < tail) {
    const i = q[head++];
    fill[i] = 1;
    const x = i % W, y = (i / W) | 0;
    const try_ = (nx, ny) => {
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) return;
      const j = ny * W + nx;
      if (seen[j] || !allowed(nx, ny)) return;
      if (diff(i, j) <= step && toRef(j) <= spread * 3) push(j);
    };
    try_(x + 1, y); try_(x - 1, y); try_(x, y + 1); try_(x, y - 1);
  }
  // A busy background (a playmat, a patterned cloth) breaks the fill above into specks. So decide the
  // margin from the card's side as well: grow the card outward from just inside its edge over pixels
  // that continue its border colour. Anything in the margin the card doesn't reach is background.
  const cw = card.width, chh = card.height, x0 = card.x, y0 = card.y, x1 = x0 + cw - 1, y1 = y0 + chh - 1;
  const grown = new Uint8Array(W * H);
  const seedOf = new Int32Array(W * H).fill(-1);
  const gq = new Int32Array(W * H);
  let gh = 0, gt = 0;
  // Seeds sit just past the band the background may reach (`inset`), so they always land on the card.
  const cornerR = Math.round(0.07 * cw), depth = inset + 3;
  const seed = (x, y) => {
    const i = y * W + x;
    if (fill[i] || grown[i]) return;
    grown[i] = 1; seedOf[i] = i; gq[gt++] = i;
  };
  for (let x = x0 + cornerR; x <= x1 - cornerR; x++) { seed(x, y0 + depth); seed(x, y1 - depth); }
  for (let y = y0 + cornerR; y <= y1 - cornerR; y++) { seed(x0 + depth, y); seed(x1 - depth, y); }
  // Everything outside the card's core: the margin plus the edge band, rounded corners included.
  const outer = (x, y) => x < x0 + depth || y < y0 + depth || x > x1 - depth || y > y1 - depth;
  while (gh < gt) {
    const i = gq[gh++];
    const x = i % W, y = (i / W) | 0, s0 = seedOf[i];
    const go = (nx, ny) => {
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) return;
      const j = ny * W + nx;
      if (grown[j] || !outer(nx, ny)) return;
      if (diff(i, j) <= step && diff(j, s0) <= step * 3.5) { grown[j] = 1; seedOf[j] = s0; gq[gt++] = j; }
    };
    go(x + 1, y); go(x - 1, y); go(x, y + 1); go(x, y - 1);
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (fill[i] || (outer(x, y) && !grown[i])) { fill[i] = 1; const o = i * 4; d[o] = d[o + 1] = d[o + 2] = 255; }
  }
  // Soften the seam: a pixel next to white that is close to the background colour turns white too.
  for (let pass = 0; pass < 2; pass++) {
    const turn = [];
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const i = y * W + x; if (fill[i] || !allowed(x, y)) continue;
      if ((fill[i - 1] || fill[i + 1] || fill[i - W] || fill[i + W]) && toRef(i) <= spread * 1.5) turn.push(i);
    }
    for (const i of turn) { fill[i] = 1; const o = i * 4; d[o] = d[o + 1] = d[o + 2] = 255; }
  }
  return img;
}

// One call for the whole job. Returns the new JPEG and the corners actually used.
export function cropCardPhoto(bytes, corners, { refine = true, game = null, graded = false } = {}) {
  if (!validCorners(corners)) throw Object.assign(new Error('Those corners don\'t outline a card. Drag the four handles onto the card\'s corners.'), { status: 400 });
  const img = decodeJpeg(bytes);
  const used = refine ? refineCorners(img, corners) : corners;
  const aspect = outputAspect({ game, graded, corners: used, width: img.width, height: img.height });
  const out = warpCard(img, used, { aspect, margin: graded ? 0.02 : 0.03 });
  return { jpeg: encodeJpeg(out, 90), corners: used, width: out.width, height: out.height };
}
