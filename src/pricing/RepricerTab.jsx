import React, { useEffect, useMemo, useState } from 'react';
import { RefreshCw, Loader, Wand2, Check, AlertTriangle, ExternalLink, Link2, X, History } from 'lucide-react';
import {
  compsForListing, compStats, costForListing, floorPrice, netAfterFees,
  applyRule, checkPrice, roundPrice, money, detectCondition, RULES,
} from './pricingLogic.js';
import { fetchSellerListings, pushPriceChanges, setListingBestOffer } from './sellerApi.js';
import { askChoice } from '../lib/dialog.jsx';
import { apiFetch } from '../lib/supabase.js';
import PromotePanel, { PromoBadges } from './PromotePanel.jsx';

const LINKS_KEY = 'cdp:priceLinks';     // itemId -> { compKey, costBasis }
const HISTORY_KEY = 'cdp:priceHistory'; // newest first, capped

function useStored(key, initial) {
  const [v, setV] = useState(() => {
    try { const s = localStorage.getItem(key); return s ? JSON.parse(s) : initial; } catch { return initial; }
  });
  const save = next => {
    setV(prev => {
      const val = typeof next === 'function' ? next(prev) : next;
      try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* storage full or blocked */ }
      return val;
    });
  };
  return [v, save];
}

const daysSince = d => (d ? Math.max(0, Math.round((Date.now() - new Date(d)) / 86400000)) : null);

export default function RepricerTab({ comps, inventory, settings, onGoToComps, onGoToListings }) {
  const [state, setState] = useState({ loading: true, error: null, demo: false, listings: [] });
  const [links, setLinks] = useStored(LINKS_KEY, {});
  const [history, setHistory] = useStored(HISTORY_KEY, []);
  const [drafts, setDrafts] = useState({});        // itemId -> string price
  const [selected, setSelected] = useState(new Set());
  const [filter, setFilter] = useState('');
  const [rule, setRule] = useState('matchMarket');
  const [buyerShipping, setBuyerShipping] = useStored('cdp:buyerShipping', '0'); // what buyers pay this seller for shipping
  const [market, setMarket] = useState(null); // { done, remaining } while refreshing
  const [amount, setAmount] = useState('0');
  const [rounding, setRounding] = useState('cents');
  const [enforceFloor, setEnforceFloor] = useState(true);
  const [editingLink, setEditingLink] = useState(null);
  const [review, setReview] = useState(null);       // array of changes awaiting confirmation
  const [pushing, setPushing] = useState(false);
  const [lastResults, setLastResults] = useState({}); // itemId -> result
  const [showHistory, setShowHistory] = useState(false);

  async function load() {
    setState(s => ({ ...s, loading: true, error: null }));
    try {
      const data = await fetchSellerListings();
      setState({ loading: false, error: null, demo: data.demo, listings: data.listings || [] });
    } catch (err) {
      setState(s => ({ ...s, loading: false, error: err.message }));
    }
  }
  useEffect(() => { load(); }, []);

  // Everything the table needs per listing, recomputed when comps/inventory/settings change.
  const rows = useMemo(() => state.listings.map(l => {
    const link = links[l.itemId] || {};
    const listing = { ...l, compKey: link.compKey || '', costBasis: link.costBasis ?? null, condition: detectCondition(l.title, 'NM') };
    const matched = compsForListing(listing, comps);
    const stats = compStats(matched);
    const cost = costForListing(listing, inventory);
    const floor = floorPrice(cost, settings, settings.defaultShipping);
    const editable = !l.listingType || l.listingType === 'FixedPriceItem';
    return { listing, stats, cost, floor, editable };
  }), [state.listings, links, comps, inventory, settings]);

  const visible = rows.filter(r => !filter || String(r.listing.title || '').toLowerCase().includes(filter.toLowerCase()));
  const ctxFor = r => ({ stats: r.stats, floor: r.floor, enforceFloor, rounding, buyerShipping });
  const lastMarket = state.listings.map(l => l.comp?.at).filter(Boolean).sort().pop() || null;

  // Automatic comps: refresh TCGplayer market + eBay competition, 15 listings per call until done.
  async function refreshMarket() {
    setMarket({ done: 0, remaining: null }); let done = 0; let lastRemaining = Infinity; let stalls = 0;
    try {
      for (;;) {
        const res = await apiFetch('/api/market', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'refresh' }) });
        const r = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(r.error || `HTTP ${res.status}`);
        done += r.processed; setMarket({ done, remaining: r.remaining });
        if (r.note) alertOnce(r.note);
        if (!r.remaining || !r.processed) break;
        stalls = r.remaining >= lastRemaining ? stalls + 1 : 0; lastRemaining = r.remaining;
        if (stalls >= 2) break;
      }
      await load();
      alertOnce(`Market data refreshed for ${done} listing${done === 1 ? '' : 's'}.`);
    } catch (err) { alertOnce(`Market refresh failed: ${err.message}`); }
    finally { setMarket(null); }
  }

  const pending = rows.map(r => {
    const raw = drafts[r.listing.itemId];
    if (raw === undefined || raw === '') return null;
    const check = checkPrice(r.listing, parseFloat(raw), ctxFor(r));
    if (check.blocked || Math.abs(check.price - r.listing.price) < 0.005) return null;
    return { row: r, ...check };
  }).filter(Boolean);

  function setDraft(itemId, value) { setDrafts(d => ({ ...d, [itemId]: value })); }

  function suggest(r) {
    const base = r.stats?.median ?? r.listing.market?.price ?? r.listing.comp?.low;
    if (!base) return;
    setDraft(r.listing.itemId, roundPrice(base, rounding).toFixed(2));
  }

  function applyBulk() {
    const next = { ...drafts };
    let skipped = 0;
    for (const r of rows) {
      if (!selected.has(r.listing.itemId) || !r.editable) continue;
      const p = applyRule(r.listing, rule, amount, ctxFor(r));
      if (p == null) { skipped++; continue; }
      next[r.listing.itemId] = p.toFixed(2);
    }
    setDrafts(next);
    const what = { matchMarket: 'a TCGplayer market price', undercut: 'eBay competition data', matchComps: 'sold comps' }[rule] || 'the data this rule needs';
    if (skipped) alertOnce(`${skipped} selected listing${skipped > 1 ? 's have' : ' has'} no ${what}, so ${skipped > 1 ? 'they were' : 'it was'} left unchanged.`);
  }

  const [notice, setNotice] = useState(null);
  function alertOnce(msg) { setNotice(msg); setTimeout(() => setNotice(null), 6000); }

  function toggleAll(on) {
    setSelected(on ? new Set(visible.filter(r => r.editable).map(r => r.listing.itemId)) : new Set());
  }

  function openReview() {
    setReview(pending.map(p => ({
      itemId: p.row.listing.itemId, sku: p.row.listing.sku || null, title: p.row.listing.title,
      oldPrice: p.row.listing.price, newPrice: p.price, warnings: p.warnings,
      reason: p.row.stats ? `comp median ${money(p.row.stats.median)} (${p.row.stats.count})` : 'manual',
      onSale: !!p.row.listing.sale,
    })));
  }

  async function confirmPush() {
    setPushing(true);
    try {
      const res = await pushPriceChanges(review.map(({ itemId, sku, oldPrice, newPrice, reason }) => ({ itemId, sku, oldPrice, newPrice, reason })));
      const byId = Object.fromEntries(res.results.map(r => [r.itemId, r]));
      setLastResults(byId);
      const okIds = new Set(res.results.filter(r => r.ok).map(r => r.itemId));
      // Update local prices for what succeeded and clear those drafts; keep failed drafts for a retry.
      setState(s => ({ ...s, listings: s.listings.map(l => okIds.has(l.itemId) ? { ...l, price: byId[l.itemId].price, sale: null } : l) }));
      setDrafts(d => Object.fromEntries(Object.entries(d).filter(([id]) => !okIds.has(id))));
      const at = new Date().toISOString();
      setHistory(h => [
        ...review.map(c => ({ at, itemId: c.itemId, title: c.title, oldPrice: c.oldPrice, newPrice: c.newPrice, ok: byId[c.itemId]?.ok, error: byId[c.itemId]?.error || null, demo: res.demo })),
        ...h,
      ].slice(0, 300));
      const failed = res.results.length - okIds.size;
      const offerFixes = res.results.filter(r => r.ok && r.warnings?.some(w => /Best Offer/.test(w))).length;
      alertOnce(`${res.demo ? 'Demo: ' : ''}${okIds.size} price${okIds.size === 1 ? '' : 's'} updated${failed ? `, ${failed} failed (drafts kept)` : ''}.`
        + (offerFixes ? ` ${offerFixes} listing${offerFixes === 1 ? '' : 's'} also had Best Offer auto-decline/accept lowered by the same %.` : '')
        + shippingMessage(res.shipping));
      setReview(null);
      setSelected(new Set());
    } catch (err) {
      alertOnce(`Push failed: ${err.message}`);
    } finally {
      setPushing(false);
    }
  }

  const selectedCount = [...selected].length;
  const cols = '28px minmax(220px, 2fr) 80px 150px 90px 110px 80px 90px 96px';
  const [offerBusy, setOfferBusy] = useState(null);
  async function toggleBestOffer(listing) {
    let enabled = listing.bestOffer === true ? false : listing.bestOffer === false ? true : null;
    if (enabled === null) {
      const pick = await askChoice(`Best Offer on "${listing.title}" (CardDesk doesn't know its current setting yet):`,
        [{ value: 'off', label: 'Turn Best Offer off' }, { value: 'on', label: 'Turn Best Offer on' }], { title: 'Best Offer' });
      if (!pick) return;
      enabled = pick === 'on';
    }
    setOfferBusy(listing.itemId);
    try {
      const res = await setListingBestOffer(listing.itemId, enabled);
      setState(s => ({ ...s, listings: s.listings.map(l => l.itemId === listing.itemId ? { ...l, bestOffer: enabled } : l) }));
      const t = res.result || {};
      alertOnce(enabled ? `Best Offer on${t.accept != null ? `: offers of ${money(t.accept)} or more accepted, under ${money(t.accept)} declined` : ''}.` : 'Best Offer off. You can now set any price.');
    } catch (err) {
      alertOnce(`Best Offer not changed: ${err.message}`);
    } finally {
      setOfferBusy(null);
    }
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16 }}>
      {state.demo && (
        <div className="bg-card" style={{ padding: '12px 16px', borderColor: 'var(--warn)', display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: '0.8rem' }}>
          <AlertTriangle size={16} className="accent-amber" style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            <strong className="accent-amber">DEMO MODE.</strong> Your eBay seller account isn't connected yet, so these are sample listings and
            nothing is sent to eBay. Connect eBay on the <button className="btn-icon" style={{ padding: 0, textDecoration: 'underline', color: 'inherit', fontSize: 'inherit', fontFamily: 'inherit' }} onClick={onGoToListings}>Marketplaces</button> view
            and sync, then your real active listings load here and pushes go straight to eBay.
          </div>
        </div>
      )}

      {/* Toolbar */}
      <section className="bg-card" style={{ padding: 16, display: 'grid', gap: 12 }}>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <div style={{ flex: '1 1 220px' }}><label>Filter listings</label><input className="bg-input" value={filter} onChange={e => setFilter(e.target.value)} placeholder="charizard, PSA 10…" /></div>
          <div style={{ width: 150 }}><label>Rounding</label>
            <select className="bg-input" value={rounding} onChange={e => setRounding(e.target.value)}>
              <option value="cents">Exact cents</option><option value="charm">End in .99</option>
            </select>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, textTransform: 'none', letterSpacing: 0, fontSize: '0.8rem', color: 'var(--ink)', marginBottom: 10, cursor: 'pointer' }}>
            <input type="checkbox" checked={enforceFloor} onChange={e => setEnforceFloor(e.target.checked)} style={{ width: 'auto' }} />
            Never price below profit floor
          </label>
          <button className="btn-ghost" onClick={load} disabled={state.loading} style={{ padding: '10px 14px', display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: '0.8rem' }}>
            {state.loading ? <Loader size={14} className="spin" /> : <RefreshCw size={14} />} Reload
          </button>
          <button className="btn-ghost" onClick={() => setShowHistory(s => !s)} style={{ padding: '10px 14px', display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: '0.8rem' }}>
            <History size={14} /> History ({history.length})
          </button>
          <button className="btn-ghost" onClick={refreshMarket} disabled={!!market || state.demo} title="TCGplayer market price + cheapest comparable eBay listings for every active listing (also runs nightly)" style={{ padding: '10px 14px', display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: '0.8rem' }}>
            {market ? <><Loader size={14} className="spin" /> {market.done}{market.remaining != null ? ` · ${market.remaining} left` : ''}</> : <><RefreshCw size={14} /> Refresh market data</>}
          </button>
          <span className="ink-faint" style={{ fontSize: '0.7rem', marginBottom: 10 }}>{lastMarket ? `Market data ${new Date(lastMarket).toLocaleString()}` : 'No market data yet'}</span>
        </div>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end', borderTop: '1px solid var(--line-soft)', paddingTop: 12 }}>
          <div className="ink-dim" style={{ fontSize: '0.75rem', marginBottom: 10 }}>BULK · {selectedCount} selected</div>
          <div style={{ width: 190 }}><label>Rule</label>
            <select className="bg-input" value={rule} onChange={e => { setRule(e.target.value); setAmount(['matchComps', 'matchMarket'].includes(e.target.value) ? '0' : e.target.value === 'undercut' ? '0.05' : ''); }}>
              {Object.entries(RULES).map(([k, r]) => <option key={k} value={k}>{r.label}</option>)}
            </select>
          </div>
          <div style={{ width: 150 }}><label>{RULES[rule].unit}</label><input className="bg-input" type="number" step="0.01" value={amount} onChange={e => setAmount(e.target.value)} placeholder={rule === 'percent' ? '-10' : ''} /></div>
          {rule === 'undercut' && (
            <div style={{ width: 170 }}><label htmlFor="buyer-ship" title="eBay low prices include the competitor's shipping. Enter what your buyers pay you for shipping so totals compare fairly. 0 = never undercut on total.">Your buyer shipping $</label>
              <input id="buyer-ship" className="bg-input" type="number" step="0.01" min="0" value={buyerShipping} onChange={e => setBuyerShipping(e.target.value)} /></div>
          )}
          <button className="btn-primary" onClick={applyBulk} disabled={!selectedCount} style={{ padding: '10px 16px', display: 'inline-flex', gap: 6, alignItems: 'center' }}>
            <Wand2 size={14} /> FILL NEW PRICES
          </button>
          <div className="ink-faint" style={{ fontSize: '0.7rem', marginBottom: 10, flex: '1 1 200px' }}>
            Fills the New Price column only. Nothing changes on eBay until you review and push.
          </div>
        </div>
        <PromotePanel selected={selected} listings={state.listings} demo={state.demo} defaultRate={Number(settings.snapPromotePct)}
          onListings={fn => setState(s => ({ ...s, listings: fn(s.listings) }))} notify={alertOnce} onReload={load} />
        {notice && <div className="accent-amber" role="status" style={{ fontSize: '0.8rem' }}>{notice}</div>}
      </section>

      {showHistory && <HistoryPanel history={history} onClear={() => setHistory([])} />}

      {/* Table */}
      <section className="bg-card" style={{ padding: 0 }}>
        <div style={{ padding: '16px 24px', borderBottom: '1px solid var(--line)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <h2 className="display-font" style={{ fontSize: '1.3rem', margin: 0 }}>ACTIVE LISTINGS · {state.listings.length}</h2>
          <button className="btn-primary" disabled={!pending.length} onClick={openReview} style={{ padding: '10px 18px' }}>
            REVIEW {pending.length} CHANGE{pending.length === 1 ? '' : 'S'} →
          </button>
        </div>
        {state.error && <div className="accent-red" style={{ padding: 24 }}>Couldn't load listings: {state.error}</div>}
        {!state.error && !state.loading && state.listings.length === 0 && <div className="ink-faint" style={{ padding: 48, textAlign: 'center' }}>No active listings found.</div>}
        {state.listings.length > 0 && (
          <div style={{ overflowX: 'auto' }}>
            <div style={{ minWidth: 900 }}>
              <div style={{ display: 'grid', gridTemplateColumns: cols, gap: 8, padding: '12px 16px', fontSize: '0.7rem', letterSpacing: '0.1em', color: 'var(--ink-dim)', textTransform: 'uppercase', borderBottom: '1px solid var(--line-soft)', alignItems: 'center' }}>
                <input type="checkbox" style={{ width: 'auto' }} checked={selectedCount > 0 && selectedCount === visible.filter(r => r.editable).length} onChange={e => toggleAll(e.target.checked)} />
                <div>Listing</div><div style={{ textAlign: 'right' }}>Current</div><div>Market · eBay low</div>
                <div style={{ textAlign: 'right' }}>Floor</div><div>New price</div><div style={{ textAlign: 'right' }}>Change</div><div style={{ textAlign: 'right' }}>Net</div><div style={{ textAlign: 'center' }}>Best Offer</div>
              </div>
              <div className="scrollable">
                {visible.map(r => (
                  <ListingRow key={r.listing.itemId} r={r} cols={cols}
                    selected={selected.has(r.listing.itemId)}
                    onSelect={on => setSelected(s => { const n = new Set(s); on ? n.add(r.listing.itemId) : n.delete(r.listing.itemId); return n; })}
                    draft={drafts[r.listing.itemId] ?? ''}
                    onDraft={v => setDraft(r.listing.itemId, v)}
                    onSuggest={() => suggest(r)}
                    check={drafts[r.listing.itemId] ? checkPrice(r.listing, parseFloat(drafts[r.listing.itemId]), ctxFor(r)) : null}
                    settings={settings}
                    result={lastResults[r.listing.itemId]}
                    onEditLink={() => setEditingLink(r.listing)}
                    onBestOffer={() => toggleBestOffer(r.listing)} offerBusy={offerBusy === r.listing.itemId}
                  />
                ))}
              </div>
            </div>
          </div>
        )}
        <div className="ink-faint" style={{ padding: '12px 24px', fontSize: '0.7rem', borderTop: '1px solid var(--line-soft)' }}>
          mkt = TCGplayer market price for the exact card (English Pokémon, Magic, Yu-Gi-Oh!, One Piece and Lorcana). eBay = cheapest comparable Buy It Now from other sellers, price + their shipping
          (same card, number, language, graded or raw); hover for the listings. Both refresh nightly. sold = your <button className="btn-icon" style={{ padding: 0, textDecoration: 'underline', color: 'inherit', fontSize: 'inherit' }} onClick={onGoToComps}>Sold Comps</button> log. Floor = cost + min profit + shipping after eBay fees. Net = what you keep after fees and shipping, before cost.
        </div>
      </section>

      {editingLink && (
        <LinkEditor listing={editingLink} value={links[editingLink.itemId] || {}}
          onSave={v => { setLinks(l => ({ ...l, [editingLink.itemId]: v })); setEditingLink(null); }}
          onClose={() => setEditingLink(null)} />
      )}

      {review && (
        <ReviewModal changes={review} demo={state.demo} pushing={pushing}
          onConfirm={confirmPush} onClose={() => !pushing && setReview(null)} />
      )}
    </div>
  );
}

// TCGplayer market price and the cheapest comparable eBay listings (automatic comps).
function MarketCell({ listing }) {
  const { market, comp, price } = listing;
  const pct = (ref) => (ref > 0 ? Math.round(((price - ref) / ref) * 100) : null);
  const badge = (p) => (p != null && Math.abs(p) >= 10
    ? <span className={p > 0 ? 'accent-red' : 'accent-green'} style={{ marginLeft: 4 }}>{p > 0 ? '▲' : '▼'}{Math.abs(p)}%</span> : null);
  if (!market && !comp) return <div className="ink-faint">no market data</div>;
  const tip = (comp?.items || []).map((c) => `${money(c.total)}${c.shipping ? ` (${money(c.price)} + ${money(c.shipping)} ship)` : ''} · ${c.seller || ''} · ${c.title}`).join('\n');
  return (
    <>
      {market && <div title={`TCGplayer market${market.name ? ` · ${market.name}` : ''}${market.set ? ` · ${market.set}` : ''}${market.number ? ` #${market.number}` : ''}`}>
        <span className="ink-faint">mkt </span><strong>{money(market.price)}</strong>{badge(pct(market.price))}</div>}
      {comp && (comp.count > 0
        ? <div title={tip}><span className="ink-faint">eBay </span><strong>{money(comp.low)}</strong><span className="ink-faint"> · {comp.count} listed</span>{badge(pct(comp.low))}</div>
        : <div className="ink-faint">no eBay competition</div>)}
    </>
  );
}

function ListingRow({ r, cols, selected, onSelect, draft, onDraft, onSuggest, check, settings, result, onEditLink, onBestOffer, offerBusy }) {
  const { listing, stats, floor, cost, editable } = r;
  const newPrice = check && !check.blocked ? check.price : null;
  const delta = newPrice != null ? newPrice - listing.price : null;
  const shownPrice = newPrice ?? listing.price;
  const net = netAfterFees(shownPrice, settings, settings.defaultShipping);
  const age = daysSince(listing.startTime);
  const vsComp = stats ? (listing.price - stats.median) / stats.median : null;

  return (
    <div className="grid-row" style={{ gridTemplateColumns: cols, gap: 8, opacity: editable ? 1 : 0.5 }}>
      <input type="checkbox" style={{ width: 'auto' }} disabled={!editable} checked={selected} onChange={e => onSelect(e.target.checked)} />
      <div style={{ minWidth: 0 }}>
        <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={listing.title}>{listing.title}</div>
        <div className="ink-faint" style={{ fontSize: '0.7rem', display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 2 }}>
          <span>{listing.condition}</span>
          {listing.quantity > 1 && <span>qty {listing.quantity}</span>}
          {listing.watchers != null && <span>{listing.watchers} watching</span>}
          <PromoBadges listing={listing} />
          {age != null && <span>{age}d listed</span>}
          {!editable && <span className="accent-amber">auction, can't reprice</span>}
          <button className="btn-icon" style={{ padding: 0, fontSize: '0.7rem', display: 'inline-flex', gap: 3, alignItems: 'center' }} onClick={onEditLink} title="Set comp search name and cost">
            <Link2 size={11} /> {listing.compKey ? `comps: "${listing.compKey}"` : 'link comps'}
          </button>
          {listing.url && <a href={listing.url} target="_blank" rel="noreferrer" className="ink-faint"><ExternalLink size={11} /></a>}
        </div>
      </div>
      <div style={{ textAlign: 'right', fontWeight: 600 }}>{money(listing.price)}</div>
      <div style={{ fontSize: '0.75rem' }}>
        <MarketCell listing={listing} />
        {stats && (
          <div title={`${money(stats.low)}–${money(stats.high)}${!stats.exactCondition ? ' · mixed condition' : ''}`}>
            <span className="ink-faint">sold </span><strong>{money(stats.median)}</strong> <span className="ink-faint">· {stats.count}</span>
            {vsComp != null && Math.abs(vsComp) >= 0.1 && (
              <span className={vsComp > 0 ? 'accent-red' : 'accent-green'} style={{ marginLeft: 6 }}>
                {vsComp > 0 ? '▲' : '▼'}{Math.abs(Math.round(vsComp * 100))}%
              </span>
            )}
          </div>
        )}
      </div>
      <div style={{ textAlign: 'right', fontSize: '0.75rem' }} title={cost != null ? `Cost ${money(cost)}` : 'No cost found. Link to set one.'}>
        {floor != null ? money(floor) : <span className="ink-faint">—</span>}
      </div>
      <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
        <input className="bg-input" type="number" step="0.01" min="0.99" disabled={!editable} value={draft}
          onChange={e => onDraft(e.target.value)} placeholder={listing.price.toFixed(2)} style={{ padding: '6px 8px' }} />
        {editable && (stats || listing.market || listing.comp?.low) && <button className="btn-icon" title={`Use ${stats ? `sold comp median ${money(stats.median)}` : listing.market ? `TCGplayer market ${money(listing.market.price)}` : `eBay low ${money(listing.comp.low)}`}`} onClick={onSuggest}><Wand2 size={14} /></button>}
      </div>
      <div style={{ textAlign: 'right', fontSize: '0.8rem' }}>
        {delta != null && Math.abs(delta) >= 0.005
          ? <span className={delta > 0 ? 'accent-green' : 'accent-red'}>{delta > 0 ? '+' : ''}{delta.toFixed(2)}</span>
          : result ? (result.ok ? <Check size={14} className="accent-green" /> : <span className="accent-red" title={result.error}>failed</span>) : <span className="ink-faint">—</span>}
        {check?.warnings?.length > 0 && <div className="accent-amber" style={{ fontSize: '0.65rem' }} title={check.warnings.join('\n')}>⚠ {check.warnings[0]}</div>}
      </div>
      <div style={{ textAlign: 'right', fontSize: '0.8rem' }} className={cost != null && net - cost < 0 ? 'accent-red' : ''}>{money(net)}</div>
      <div style={{ textAlign: 'center' }}>
        {r.editable && (
          <button type="button" role="switch" aria-checked={listing.bestOffer === true ? 'true' : listing.bestOffer === false ? 'false' : 'mixed'}
            aria-label={`Best Offer for ${listing.title}: ${listing.bestOffer === true ? 'on' : listing.bestOffer === false ? 'off' : 'not known'}`}
            className="btn-ghost" disabled={offerBusy} onClick={onBestOffer}
            title={listing.bestOffer === true ? 'Best Offer is on. Turn it off to set any price.' : listing.bestOffer === false ? 'Best Offer is off. Turn it on: offers at 90% of the price and up are accepted.' : 'Best Offer setting not known yet. Choose on or off.'}
            style={{ padding: '4px 10px', fontSize: '0.72rem', minWidth: 64, fontWeight: 700,
              ...(listing.bestOffer === true ? { background: 'var(--good-wash)', borderColor: 'var(--leaf)', color: 'var(--leaf-deep)' } : {}) }}>
            {offerBusy ? <Loader size={11} className="spin" /> : listing.bestOffer === true ? 'On' : listing.bestOffer === false ? 'Off' : 'On / off?'}
          </button>
        )}
      </div>
    </div>
  );
}

function LinkEditor({ listing, value, onSave, onClose }) {
  const [compKey, setCompKey] = useState(value.compKey || '');
  const [costBasis, setCostBasis] = useState(value.costBasis ?? '');
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'var(--scrim)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50, padding: 16 }} onClick={onClose}>
      <div className="bg-card-raised" style={{ padding: 24, maxWidth: 480, width: '100%' }} onClick={e => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
          <h3 className="display-font" style={{ margin: 0, fontSize: '1.3rem' }}>LINK COMPS & COST</h3>
          <button className="btn-icon" onClick={onClose}><X size={16} /></button>
        </div>
        <p className="ink-dim" style={{ fontSize: '0.75rem' }}>{listing.title}</p>
        <div style={{ display: 'grid', gap: 12 }}>
          <div><label>Comp search name</label><input className="bg-input" value={compKey} onChange={e => setCompKey(e.target.value)} placeholder="e.g. Charizard VMAX Darkness Ablaze" />
            <div className="ink-faint" style={{ fontSize: '0.7rem', marginTop: 4 }}>Matched against card names in Sold Comps. Leave blank to match on the listing title.</div></div>
          <div><label>Cost basis ($)</label><input className="bg-input" type="number" step="0.01" value={costBasis} onChange={e => setCostBasis(e.target.value)} placeholder="from inventory if blank" /></div>
          <button className="btn-primary" style={{ padding: 10 }} onClick={() => onSave({ compKey: compKey.trim(), costBasis: costBasis === '' ? null : parseFloat(costBasis) })}>SAVE</button>
        </div>
      </div>
    </div>
  );
}

function ReviewModal({ changes, demo, pushing, onConfirm, onClose }) {
  const up = changes.filter(c => c.newPrice > c.oldPrice).length;
  const totalDelta = changes.reduce((a, c) => a + (c.newPrice - c.oldPrice), 0);
  const flagged = changes.filter(c => c.warnings.length).length;
  const onSale = changes.filter(c => c.onSale).length;
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'var(--scrim)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50, padding: 16 }} onClick={onClose}>
      <div className="bg-card-raised" style={{ padding: 24, maxWidth: 720, width: '100%', maxHeight: '85vh', display: 'flex', flexDirection: 'column' }} onClick={e => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3 className="display-font" style={{ margin: 0, fontSize: '1.4rem' }}>REVIEW {changes.length} PRICE CHANGE{changes.length === 1 ? '' : 'S'}</h3>
          <button className="btn-icon" onClick={onClose} disabled={pushing}><X size={16} /></button>
        </div>
        <div className="ink-dim" style={{ fontSize: '0.8rem', margin: '8px 0 12px' }}>
          {up} up · {changes.length - up} down · net list value {totalDelta >= 0 ? '+' : ''}{money(totalDelta)}
          {flagged > 0 && <span className="accent-amber"> · {flagged} flagged</span>}
        </div>
        {!demo && changes.length - up > 0 && (
          <div className="ink-faint" style={{ fontSize: '0.7rem', marginBottom: 10 }}>
            If a listing's Best Offer auto-decline or auto-accept amount blocks a lower price, CardDesk lowers it by the same % so your offer rules stay the same.
          </div>
        )}
        {!demo && onSale > 0 && (
          <div className="accent-amber" style={{ fontSize: '0.75rem', marginBottom: 10 }}>
            {onSale} of these {onSale === 1 ? 'is' : 'are'} on sale. Changing the price takes {onSale === 1 ? 'it' : 'them'} out of the sale on eBay.
          </div>
        )}
        <div className="scrollable" style={{ flex: 1, border: '1px solid var(--line)' }}>
          {changes.map(c => (
            <div key={c.itemId} className="grid-row" style={{ gridTemplateColumns: '1fr 80px 20px 80px' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.title}</div>
                {c.warnings.length > 0 && <div className="accent-amber" style={{ fontSize: '0.7rem' }}>⚠ {c.warnings.join(' · ')}</div>}
              </div>
              <div style={{ textAlign: 'right' }} className="ink-dim">{money(c.oldPrice)}</div>
              <div className="ink-faint">→</div>
              <div style={{ textAlign: 'right', fontWeight: 600 }} className={c.newPrice > c.oldPrice ? 'accent-green' : 'accent-red'}>{money(c.newPrice)}</div>
            </div>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16, flexWrap: 'wrap' }}>
          <button className="btn-ghost" onClick={onClose} disabled={pushing} style={{ padding: '10px 16px' }}>Back</button>
          <button className="btn-primary" onClick={onConfirm} disabled={pushing} style={{ padding: '10px 18px', display: 'inline-flex', gap: 6, alignItems: 'center' }}>
            {pushing && <Loader size={14} className="spin" />}
            {demo ? 'SIMULATE (DEMO)' : `PUSH ${changes.length} TO EBAY`}
          </button>
        </div>
      </div>
    </div>
  );
}

function HistoryPanel({ history, onClear }) {
  return (
    <section className="bg-card" style={{ padding: 0 }}>
      <div style={{ padding: '12px 24px', borderBottom: '1px solid var(--line)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h3 className="display-font" style={{ margin: 0, fontSize: '1.1rem' }}>PRICE CHANGE HISTORY</h3>
        {history.length > 0 && <button className="btn-ghost" onClick={onClear} style={{ padding: '6px 10px', fontSize: '0.75rem' }}>Clear</button>}
      </div>
      {history.length === 0 ? <div className="ink-faint" style={{ padding: 24, textAlign: 'center', fontSize: '0.8rem' }}>No price changes yet.</div> : (
        <div className="scrollable" style={{ maxHeight: 260 }}>
          {history.map((h, i) => (
            <div key={i} className="grid-row" style={{ gridTemplateColumns: '140px 1fr 70px 70px 70px', fontSize: '0.75rem' }}>
              <div className="ink-faint">{new Date(h.at).toLocaleString()}</div>
              <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{h.title}</div>
              <div style={{ textAlign: 'right' }} className="ink-dim">{money(h.oldPrice)}</div>
              <div style={{ textAlign: 'right' }}>{money(h.newPrice)}</div>
              <div style={{ textAlign: 'right' }} className={h.ok ? 'accent-green' : 'accent-red'} title={h.error || ''}>{h.ok ? (h.demo ? 'demo' : 'done') : 'failed'}</div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// Prices that crossed the shipping cutoff move the listing to the envelope or parcel policy (server side).
function shippingMessage(shipping) {
  const moved = (shipping?.moved || []).filter(m => m.ok).length;
  const stuck = (shipping?.moved || []).filter(m => !m.ok).length + (shipping?.skipped || []).length;
  return (moved ? ` Shipping moved to the right envelope or parcel policy on ${moved} listing${moved === 1 ? '' : 's'}.` : '')
    + (stuck ? ` ${stuck} listing${stuck === 1 ? '' : 's'} crossed the shipping cutoff but kept their shipping: check them on eBay.` : '')
    + (shipping?.error ? ` ${shipping.error}` : '');
}
