// Japanese Pokémon priced from TCGplayer's "Pokemon Japan" table (TCGCSV category 85), and that price
// used wherever English cards use the catalog: Snap to List, collection, buy offers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lookupCard, lookupPokemonJapan } from '../netlify/lib/card-catalog.js';
import { applyIdentification, catalogHasLanguage, catalogPriceFits } from '../netlify/lib/snap-logic.js';
import { valueCard } from '../netlify/lib/buy-offer.js';
import { valueRead } from '../netlify/lib/collection.js';

const read = (over = {}) => ({ is_trading_card: true, game: 'pokemon', card_name: 'Charizard ex', collector_number: '006/165', set_code: 'SV2a', set_name: null,
  language: 'Japanese', finish: 'holo', variant: null, rarity: null, graded: false, grader: null, grade: null, condition_guess: 'NM', possible_misprint: false,
  confidence: 0.95, ...over });

function fakeWeb(routes) {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(String(url));
    const hit = Object.entries(routes).find(([k]) => String(url).includes(k));
    if (!hit) return new Response('{"error":"not found"}', { status: 404 });
    return new Response(JSON.stringify(hit[1]));
  };
  return { fetchImpl, asked };
}
const product = (id, name, number, rarity) => ({ productId: id, name, imageUrl: `https://tcgplayer-cdn.tcgplayer.com/product/${id}_200w.jpg`, url: `https://www.tcgplayer.com/product/${id}`,
  extendedData: [{ name: 'Number', value: number }, { name: 'Rarity', value: rarity }] });
// Shapes copied from the live feed (Dec 2026).
const jpWeb = () => fakeWeb({
  'tcgcsv.com/tcgplayer/85/groups': { results: [{ groupId: 23599, name: 'SV2a: Pokemon Card 151', abbreviation: 'SV2a' }, { groupId: 23909, name: 'SV8a: Terastal Fest ex', abbreviation: 'SV8a' },
    { groupId: 24200, name: 'World Hobby Fair', abbreviation: '' }] },
  'tcgcsv.com/tcgplayer/85/23599/products': { results: [product(566351, 'Charizard ex - 006/165', '006/165', 'Double Rare'), product(566544, 'Charizard ex - 201/165', '201/165', 'Special Art Rare'),
    product(566495, 'Mewtwo - 150/165', '150/165', 'Rare'), product(566691, 'Mewtwo (Poke Ball Pattern)', '150/165', 'Rare'), product(566692, 'Mewtwo (Master Ball Pattern)', '150/165', 'Rare'),
    product(565300, 'Bulbasaur - 001/165', '001/165', 'Common')] },
  'tcgcsv.com/tcgplayer/85/23599/prices': { results: [{ productId: 566351, subTypeName: 'Holofoil', marketPrice: 2.55, midPrice: 3 }, { productId: 566544, subTypeName: 'Holofoil', marketPrice: 340.43 },
    { productId: 566495, subTypeName: 'Holofoil', marketPrice: 0.46 }, { productId: 566691, subTypeName: 'Holofoil', marketPrice: 2.76 }, { productId: 566692, subTypeName: 'Holofoil', marketPrice: 41.5 },
    { productId: 565300, subTypeName: 'Normal', marketPrice: 0.12 }, { productId: 565300, subTypeName: 'Reverse Holofoil', marketPrice: 0.35 }] },
  // The English catalog, used only to confirm a Japanese card it can't place.
  'api.tcgdex.net/v2/en/cards?name=Charizard': [{ id: 'sv03.5-006', localId: '006', name: 'Charizard ex' }],
  'api.tcgdex.net/v2/en/cards/sv03.5-006': { id: 'sv03.5-006', localId: '006', name: 'Charizard ex', set: { name: '151', cardCount: { official: 165 } }, pricing: { tcgplayer: { holofoil: { marketPrice: 7.5 } } } },
});

test('Japanese Pokémon: the printed set code and number find the card in TCGplayer\'s Japanese table', async () => {
  const web = jpWeb();
  const c = await lookupCard(read(), web.fetchImpl);
  assert.deepEqual([c.source, c.language, c.name, c.setName, c.number, c.rarity, c.marketPrice, c.priceKey, c.matchLevel, c.versions],
    ['tcgcsv', 'Japanese', 'Charizard ex', 'SV2a: Pokemon Card 151', '006/165', 'Double Rare', 2.55, 'Japanese, Holofoil', 'exact', 1]);
  assert.match(c.imageUrl, /_400w\.jpg$/);
  assert.ok(!web.asked.some((u) => u.includes('tcgdex')));                    // found: the English catalog isn't asked
  assert.ok(!web.asked.some((u) => u.includes('/tcgplayer/2/')));              // and not the Yu-Gi-Oh! table

  // The set code is read case-insensitively; the secret rare has its own price.
  const sar = await lookupPokemonJapan(read({ collector_number: '201/165', set_code: 'sv2a' }), jpWeb().fetchImpl);
  assert.deepEqual([sar.rarity, sar.marketPrice], ['Special Art Rare', 340.43]);

  // Special prints share a number: the variant picks one; without one the standard print is the card.
  const std = await lookupPokemonJapan(read({ card_name: 'Mewtwo', collector_number: '150/165' }), jpWeb().fetchImpl);
  assert.deepEqual([std.id, std.marketPrice, std.versions], ['566495', 0.46, 1]);
  const ball = await lookupPokemonJapan(read({ card_name: 'Mewtwo', collector_number: '150/165', variant: 'Master Ball Pattern' }), jpWeb().fetchImpl);
  assert.deepEqual([ball.id, ball.marketPrice], ['566692', 41.5]);
  // "Pattern" alone could be either: no price is guessed and it's marked as having versions.
  const unsure = await lookupPokemonJapan(read({ card_name: 'Mewtwo', collector_number: '150/165', variant: 'Pattern' }), jpWeb().fetchImpl);
  assert.deepEqual([unsure.marketPrice, unsure.versions, unsure.matchLevel], [null, 2, 'number']);

  // The finish picks the price row (reverse holo vs normal).
  const rev = await lookupPokemonJapan(read({ card_name: 'Bulbasaur', collector_number: '001/165', finish: 'reverse_holo' }), jpWeb().fetchImpl);
  assert.deepEqual([rev.marketPrice, rev.priceKey], [0.35, 'Japanese, Reverse Holofoil']);
  const plain = await lookupPokemonJapan(read({ card_name: 'Bulbasaur', collector_number: '001/165', finish: 'normal' }), jpWeb().fetchImpl);
  assert.equal(plain.marketPrice, 0.12);

  // No set code but the set's name: found, as a number match rather than exact.
  const byName = await lookupPokemonJapan(read({ set_code: null, set_name: 'Pokemon Card 151' }), jpWeb().fetchImpl);
  assert.deepEqual([byName.marketPrice, byName.matchLevel], [2.55, 'number']);
  // A wrong total doesn't match another card with the same number.
  assert.equal(await lookupPokemonJapan(read({ collector_number: '006/190' }), jpWeb().fetchImpl), null);
});

test('Japanese Pokémon the table can\'t place fall back to the English catalog for identity only', async () => {
  const c = await lookupCard(read({ set_code: null }), jpWeb().fetchImpl);
  assert.equal(c.source, 'tcgdex');
  assert.equal(c.language, undefined);
  assert.equal(catalogPriceFits(read(), c), false);                           // its English price isn't used
  // English cards never touch the Japanese table.
  const web = jpWeb();
  await lookupCard(read({ language: 'English', set_code: null }), web.fetchImpl);
  assert.ok(!web.asked.some((u) => u.includes('/85/')));
});

test('which languages have catalog prices', () => {
  assert.equal(catalogHasLanguage('pokemon', 'Japanese'), true);
  assert.equal(catalogHasLanguage('pokemon', 'English'), true);
  assert.equal(catalogHasLanguage('pokemon', 'Korean'), false);
  assert.equal(catalogHasLanguage('yugioh', 'Japanese'), false);
  assert.equal(catalogPriceFits({ language: 'Japanese' }, { language: 'Japanese' }), true);
  assert.equal(catalogPriceFits({ language: 'English' }, { source: 'tcgdex' }), true);
});

const jpCatalog = (over = {}) => ({ source: 'tcgcsv', language: 'Japanese', id: '566351', name: 'Charizard ex', setName: 'SV2a: Pokemon Card 151', number: '006/165',
  rarity: 'Double Rare', marketPrice: 2.55, priceKey: 'Japanese, Holofoil', matchLevel: 'exact', versions: 1, ...over });

test('Snap to List: a Japanese card matched exactly is priced from TCGplayer like an English card', () => {
  const ok = applyIdentification({ read: read(), catalog: jpCatalog(), ebayMedian: 9 });
  assert.deepEqual([ok.market_price, ok.price_source, ok.status, ok.review_reasons], [2.55, 'TCGplayer market (Japanese, Holofoil)', 'ready', []]);
  // A looser match is still priced from TCGplayer but held for a look.
  const loose = applyIdentification({ read: read(), catalog: jpCatalog({ matchLevel: 'number' }) });
  assert.deepEqual([loose.market_price, loose.review_reasons], [2.55, ['non_english']]);
  // No Japanese price found: eBay listings, as before.
  const none = applyIdentification({ read: read(), catalog: jpCatalog({ marketPrice: null }), ebayMedian: 9 });
  assert.equal(none.market_price, 9);
  assert.ok(none.review_reasons.includes('ebay_median'));
  // An English catalog match for a Japanese card: its price is not used.
  const english = applyIdentification({ read: read(), catalog: { ...jpCatalog(), language: undefined, source: 'tcgdex', marketPrice: 7.5 }, ebayMedian: 9 });
  assert.equal(english.market_price, 9);
  assert.ok(english.review_reasons.includes('non_english'));
});

test('collection and buy offers use the Japanese TCGplayer price too', async () => {
  const browseSearch = async () => { throw new Error('eBay should not be asked'); };
  const v = await valueCard(read(), { deps: { lookupCard: async () => jpCatalog(), browseSearch } });
  assert.deepEqual([v.market_price, v.market_source], [2.55, 'tcgplayer']);
  const c = await valueRead(read(), { deps: { lookupCard: async () => jpCatalog(), browseSearch } });
  assert.deepEqual([c.market, c.source, c.key], [2.55, 'tcgplayer', 'Japanese, Holofoil']);
  // The English print's price is never used for a Japanese card.
  const items = [{ title: 'Charizard ex 006/165 SV2a Japanese', price: { value: '4' }, shippingOptions: [{ shippingCost: { value: '1' } }], buyingOptions: ['FIXED_PRICE'], seller: { username: 'x' } }];
  const v2 = await valueCard(read(), { deps: { lookupCard: async () => ({ ...jpCatalog(), language: undefined, source: 'tcgdex', marketPrice: 7.5 }), browseSearch: async () => ({ items }) } });
  assert.notEqual(v2.market_price, 7.5);
});
