// netlify/lib/photo-orient.js
// Turning a photo upright in the Straighten & crop editor. Browser-safe (the editor imports it).
//
// The editor shows the photo turned by `r` degrees clockwise (0, 90, 180 or 270) so the card stands
// upright, and the corner dots live in that turned view. Corners sent to the server are always in the
// photo's own coordinates, named by the card's own corners (tl is the card's top-left), which is what
// makes the straightened card come out the right way up.

export const KEYS = ['tl', 'tr', 'br', 'bl'];
const norm = (r) => ((Math.round(r / 90) * 90) % 360 + 360) % 360;

// A point in the photo (fractions 0-1) -> where it shows in the view turned r degrees clockwise.
export function toView({ x, y }, r) {
  switch (norm(r)) {
    case 90: return { x: 1 - y, y: x };
    case 180: return { x: 1 - x, y: 1 - y };
    case 270: return { x: y, y: 1 - x };
    default: return { x, y };
  }
}
// A point in the turned view -> the same point in the photo.
export function toPhoto({ x, y }, r) {
  switch (norm(r)) {
    case 90: return { x: y, y: 1 - x };
    case 180: return { x: 1 - x, y: 1 - y };
    case 270: return { x: 1 - y, y: x };
    default: return { x, y };
  }
}
export const mapCorners = (c, fn) => Object.fromEntries(KEYS.map((k) => [k, fn(c[k])]));

// Which way to turn the photo so the card stands upright: from where the card's top edge is,
// relative to its bottom edge (in pixels, so a wide photo doesn't skew the answer).
export function uprightRotation(corners, width = 1, height = 1) {
  if (!corners || !KEYS.every((k) => corners[k] && Number.isFinite(corners[k].x) && Number.isFinite(corners[k].y))) return 0;
  const ux = ((corners.tl.x + corners.tr.x) - (corners.bl.x + corners.br.x)) / 2 * width;
  const uy = ((corners.tl.y + corners.tr.y) - (corners.bl.y + corners.br.y)) / 2 * height;
  if (Math.abs(uy) >= Math.abs(ux)) return uy <= 0 ? 0 : 180;    // top is up (or upside down)
  return ux > 0 ? 270 : 90;                                       // top points right: turn left; points left: turn right
}

// The dots are named by where they sit on screen. Turning the view a quarter clockwise moves the
// bottom-left dot to the top-left, and so on; this keeps each name on the same screen corner.
export function turnView(cView, r, by) {
  const photo = mapCorners(cView, (p) => toPhoto(p, r));
  const next = norm(r + by);
  const moved = mapCorners(photo, (p) => toView(p, next));
  const order = by > 0 ? { tl: 'bl', tr: 'tl', br: 'tr', bl: 'br' } : { tl: 'tr', tr: 'br', br: 'bl', bl: 'tl' };
  return { r: next, corners: Object.fromEntries(KEYS.map((k) => [k, moved[order[k]]])) };
}

// The turned photo's size: a quarter turn swaps width and height.
export const viewSize = (width, height, r) => (norm(r) % 180 ? { width: height, height: width } : { width, height });
