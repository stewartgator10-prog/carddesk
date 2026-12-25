// A sold card whose inventory row was deleted: the sale shows up for review again, and the card can be
// added back, sold and linked to the sale, with its cost from the Snap card that listed it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recompute, restoreSoldCard } from '../netlify/lib/ebay-orders.js';
import { normalizeOrder } from '../netlify/lib/pnl.js';
import { fakeDb } from './fake-db.js';

const U = 'u1';
function pidgeot(extra = {}) {
  const { order, lines } = normalizeOrder({
    orderId: '22-15491-96503', creationDate: '2026-12-03T15:02:06Z', totalMarketplaceFee: { value: '2.69' },
    pricingSummary: { priceSubtotal: { value: '17.98' }, deliveryCost: { value: '1.36' }, total: { value: '19.34' } },
    lineItems: [{ lineItemId: '10086095667022', legacyItemId: '407403728221', sku: 'SNAP-018966E7D3', title: 'Pidgeot ex 225/197 | Pokemon Obsidian Flames | Special illustration rare',
      quantity: 1, lineItemCost: { value: '17.98' }, deliveryCost: { shippingCost: { value: '1.36' } } }],
  }, U);
  // As it is in the database now: matched by item id once, then the card's row was deleted (link set to null).
  return fakeDb({
    ebay_orders: [order],
    ebay_order_lines: lines.map((l) => ({ ...l, match_status: 'auto', match_method: 'item_id', match_confidence: 1, inventory_id: null })),
    ebay_transactions: [],
    inventory: [{ id: 'other', user_id: U, card_name: 'Pidgeotto 208/197', status: 'Sold', cost_basis: 5, ebay_item_id: '407403606392', ebay_order_line_id: 'X' }],
    snap_items: [{ id: '018966e7-d383-4869-b14e-2c08c2bb5a7a', user_id: U, status: 'listed', title: 'Pidgeot ex 225/197 | Pokemon Obsidian Flames | Special illustration rare',
      game: 'pokemon', catalog_set: 'Obsidian Flames', condition: 'NM', cost_basis: 13.5, cost_source: 'entered', ebay_item_id: '407403728221', sku: 'SNAP-018966E7D3', listed_at: '2026-12-02T03:33:56Z' }],
    settings: [],
    ...extra,
  });
}

test('a sale whose card was deleted goes back to review on the next sync instead of staying "auto-matched" with nothing', async () => {
  const db = pidgeot();
  const r = await recompute(db, U, ['22-15491-96503']);
  assert.equal(r.orphaned, 1);
  const line = db.tables.ebay_order_lines[0];
  assert.equal(line.match_status, 'unmatched');
  assert.equal(line.profit, null);
});

test('Pidgeot ex: added back as sold with its $13.50 cost from the Snap card; profit counts; a second try is refused', async () => {
  const db = pidgeot();
  const line = db.tables.ebay_order_lines[0];
  const r = await restoreSoldCard(db, U, line, {}, () => 'restored-1');
  assert.deepEqual(r, { inventory_id: 'restored-1', cost_basis: 13.5, from_snap: true });
  const inv = db.tables.inventory.find((i) => i.id === 'restored-1');
  assert.deepEqual([inv.status, inv.cost_basis, inv.ebay_item_id, inv.sku, inv.set_name, inv.game, inv.ebay_order_line_id, inv.sold_at, inv.acquired_at],
    ['Sold', 13.5, '407403728221', 'SNAP-018966E7D3', 'Obsidian Flames', 'Pokémon', '10086095667022', '2026-12-03', '2026-12-02']);
  const after = db.tables.ebay_order_lines[0];
  assert.deepEqual([after.inventory_id, after.match_status, after.match_method], ['restored-1', 'confirmed', 'manual']);
  assert.equal(after.cost_basis, 13.5);
  assert.ok(after.profit != null);
  // Survives the next sync: no duplicate, still linked.
  await recompute(db, U, ['22-15491-96503']);
  assert.equal(db.tables.inventory.filter((i) => i.ebay_item_id === '407403728221').length, 1);
  assert.equal(db.tables.ebay_order_lines[0].inventory_id, 'restored-1');
  await assert.rejects(restoreSoldCard(db, U, db.tables.ebay_order_lines[0], {}), /already linked/);
});

test('with no Snap card the seller types the cost; a typed cost wins; an existing card for the listing is pointed to', async () => {
  const db = pidgeot({ snap_items: [] });
  const line = db.tables.ebay_order_lines[0];
  await assert.rejects(restoreSoldCard(db, U, line, {}), (e) => e.need_cost === true && /What did you pay/.test(e.message));
  await assert.rejects(restoreSoldCard(db, U, line, { costBasis: 'abc' }), /number of dollars/);
  const r = await restoreSoldCard(db, U, line, { costBasis: 12 }, () => 'typed');
  assert.equal(r.cost_basis, 12);
  assert.equal(db.tables.inventory.find((i) => i.id === 'typed').card_name, line.title);

  const db2 = pidgeot({ inventory: [{ id: 'still-here', user_id: U, card_name: 'Pidgeot ex', status: 'In Stock', cost_basis: 13.5, ebay_item_id: '407403728221' }] });
  await assert.rejects(restoreSoldCard(db2, U, db2.tables.ebay_order_lines[0], {}), (e) => e.inventory_id === 'still-here');
});
