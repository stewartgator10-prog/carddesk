// Promotions for the Repricer: eBay Promoted Listings (ads) and sales (markdowns) on the
// listings the seller has ticked. Every change asks first; nothing reaches eBay without a yes.
import React, { useEffect, useState } from 'react';
import { Loader, Megaphone, Tag, X } from 'lucide-react';
import { askConfirm } from '../lib/dialog.jsx';
import { promoCall as call } from './promoApi.js';
import WatcherOffers from './WatcherOffers.jsx';
import PromoResults from './PromoResults.jsx';
import PromotionBuilder from './PromotionBuilder.jsx';
import ShippingRules from './ShippingRules.jsx';

const day = (iso) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const time = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const failures = (results = []) => results.filter((r) => !r.ok);
function summary(results, verb) {
  const ok = results.filter((r) => r.ok).length;
  const bad = failures(results);
  const why = [...new Set(bad.map((r) => r.error))].slice(0, 2).join(' · ');
  return `${plural(ok, 'listing')} ${verb}.${bad.length ? ` ${bad.length} not changed: ${why}` : ''}`;
}

export default function PromotePanel({ selected, listings, demo, defaultRate, onListings, notify, onReload }) {
  const [rate, setRate] = useState(String(defaultRate > 0 ? defaultRate : 5));
  const [pct, setPct] = useState('15');
  const [days, setDays] = useState('7');
  const [busy, setBusy] = useState(null);
  const [sales, setSales] = useState([]);
  const [hidden, setHidden] = useState(false);   // plan doesn't include promotions
  const [view, setView] = useState('promote');

  async function loadSales() {
    try { const d = await call(); setSales(d.sales || []); if (d.sync?.changed) onReload?.(); }
    catch (e) { if (e.status === 402) setHidden(true); }
  }
  useEffect(() => { loadSales(); }, [demo]);

  if (hidden) return null;
  const picked = listings.filter((l) => selected.has(l.itemId));
  const n = picked.length;
  const inSale = picked.filter((l) => l.sale).length;
  const live = demo ? 'Demo: nothing is sent to eBay. ' : '';

  async function promote(off) {
    const r = Math.round(Number(rate) * 10) / 10;
    if (!off && !(r >= 2 && r <= 100)) { notify('The ad rate must be between 2% and 100%.'); return; }
    const ok = await askConfirm(off
      ? `${live}Stop promoting ${plural(n, 'listing')} on eBay?`
      : `${live}Promote ${plural(n, 'listing')} on eBay at a ${r}% ad rate? eBay charges ${r}% of the sale price only when a promoted listing sells. Listings already promoted change to ${r}%.`,
    { title: off ? 'Stop promoting' : 'Promoted Listings', confirmLabel: off ? 'Stop promoting' : `Promote ${n}` });
    if (!ok) return;
    setBusy(off ? 'unpromote' : 'promote');
    try {
      const d = await call({ action: off ? 'unpromote' : 'promote', itemIds: picked.map((l) => l.itemId), ...(off ? {} : { rate: r }) });
      const done = new Set(d.results.filter((x) => x.ok).map((x) => String(x.item_id)));
      onListings((ls) => ls.map((l) => (done.has(String(l.itemId)) ? { ...l, promoRate: off ? null : r } : l)));
      notify(`${demo ? 'Demo: ' : ''}${summary(d.results, off ? 'no longer promoted' : `promoted at ${r}%`)}`);
    } catch (e) { notify(`Promotion not changed: ${e.message}`); }
    finally { setBusy(null); }
  }

  async function startSale() {
    const p = Number(pct), d = Number(days);
    if (!Number.isInteger(p) || p < 5 || p > 80) { notify('The sale must be a whole percent from 5% to 80% off.'); return; }
    if (!Number.isInteger(d) || d < 1 || d > 45) { notify('A sale runs from 1 to 45 days.'); return; }
    const ok = await askConfirm(`${live}Put ${plural(n, 'listing')} on sale at ${p}% off for ${plural(d, 'day')}, starting in about 2 minutes? Buyers see the old price crossed out.\n\n`
      + 'Changing the price of a card while it is on sale takes it out of the sale. eBay only allows sales for sellers with an eBay Store.'
      + (inSale ? `\n\n${plural(inSale, 'listing')} already in a sale will be skipped.` : ''),
    { title: 'Start a sale', confirmLabel: `Start ${p}% off sale` });
    if (!ok) return;
    setBusy('sale');
    try {
      const r = await call({ action: 'start_sale', itemIds: picked.map((l) => l.itemId), pct: p, days: d });
      if (!r.started) { notify(r.error || summary(r.results, 'put on sale')); return; }
      const done = new Set(r.results.filter((x) => x.ok).map((x) => String(x.item_id)));
      const ends = r.sale?.ends_at || new Date(Date.now() + d * 86400000).toISOString();
      onListings((ls) => ls.map((l) => (done.has(String(l.itemId)) ? { ...l, sale: { id: r.sale?.id || 'demo', pct: p, endsAt: ends } } : l)));
      notify(`${demo ? 'Demo: ' : ''}${summary(r.results, `on sale at ${p}% off until ${day(ends)}`)}`);
      loadSales();
    } catch (e) { notify(`Sale not started: ${e.message}`); }
    finally { setBusy(null); }
  }

  async function endSale(s) {
    const ok = await askConfirm(`End the ${s.pct}% off sale on ${plural(s.listings, 'listing')}${s.status === 'running' ? ' early? eBay keeps a sale for at least 24 hours from its start, so a new sale ends at that point' : '? It hasn\'t started yet, so it is cancelled'}.`,
      { title: 'End sale', confirmLabel: 'End sale', danger: true });
    if (!ok) return;
    setBusy(`end:${s.id}`);
    try {
      const r = await call({ action: 'end_sale', saleId: s.id });
      notify(r.ended ? `Sale ${s.status === 'scheduled' ? 'cancelled' : `ends ${time(r.ends_at)}`}.${r.note && s.status !== 'scheduled' ? ` ${r.note}.` : ''}` : r.note || 'Sale not changed.');
      if (s.status === 'scheduled') onListings((ls) => ls.map((l) => (l.sale?.id === s.id ? { ...l, sale: null } : l)));
      else onListings((ls) => ls.map((l) => (l.sale?.id === s.id ? { ...l, sale: { ...l.sale, endsAt: r.ends_at } } : l)));
      loadSales();
    } catch (e) { notify(`Sale not ended: ${e.message}`); }
    finally { setBusy(null); }
  }

  const spin = (k) => (busy === k ? <Loader size={14} className="spin" /> : null);
  const open = sales.filter((s) => s.status !== 'ended');
  const tabs = [['promote', 'Promote & sales'], ['builder', 'Discounts & coupons'], ['shipping', 'Combined shipping'], ['watchers', 'Offers to watchers'], ['results', 'Results']];
  return (
    <div style={{ display: 'grid', gap: 12, borderTop: '1px solid var(--line-soft)', paddingTop: 12 }} aria-label="Promotions">
      <div role="tablist" aria-label="Promotion tools" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {tabs.map(([k, label]) => (
          <button key={k} role="tab" aria-selected={view === k} className="btn-ghost" onClick={() => setView(k)}
            style={{ padding: '6px 12px', fontSize: '0.78rem', fontWeight: 700, ...(view === k ? { background: 'var(--ink)', color: 'var(--paper)', borderColor: 'var(--ink)' } : {}) }}>{label}</button>
        ))}
      </div>
      {view === 'builder' && <PromotionBuilder selected={selected} demo={demo} notify={notify} />}
      {view === 'shipping' && <ShippingRules selected={selected} demo={demo} notify={notify} />}
      {view === 'watchers' && <WatcherOffers demo={demo} notify={notify} />}
      {view === 'results' && <PromoResults demo={demo} />}
      {view === 'promote' && <>
      <div className="ink-dim" style={{ fontSize: '0.75rem' }}>PROMOTE · {n} selected <span className="ink-faint">(tick listings below, or the top box for all)</span></div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <div style={{ width: 120 }}><label htmlFor="promo-rate">Ad rate %</label>
          <input id="promo-rate" className="bg-input" type="number" step="0.1" min="2" max="100" value={rate} onChange={(e) => setRate(e.target.value)} /></div>
        <button className="btn-primary" disabled={!n || !!busy} onClick={() => promote(false)} style={{ padding: '10px 14px', display: 'inline-flex', gap: 6, alignItems: 'center' }}>
          {spin('promote') || <Megaphone size={14} />} Promote
        </button>
        <button className="btn-ghost" disabled={!n || !!busy} onClick={() => promote(true)} style={{ padding: '10px 14px', display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: '0.8rem' }}>
          {spin('unpromote')} Stop promoting
        </button>
        <div className="ink-faint" style={{ fontSize: '0.7rem', marginBottom: 10, flex: '1 1 180px' }}>
          Promoted Listings: eBay shows the listing higher and charges the ad rate only when it sells.
        </div>
      </div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <div style={{ width: 120 }}><label htmlFor="sale-pct">Sale % off</label>
          <input id="sale-pct" className="bg-input" type="number" step="1" min="5" max="80" value={pct} onChange={(e) => setPct(e.target.value)} /></div>
        <div style={{ width: 120 }}><label htmlFor="sale-days">Days</label>
          <input id="sale-days" className="bg-input" type="number" step="1" min="1" max="45" value={days} onChange={(e) => setDays(e.target.value)} /></div>
        <button className="btn-primary" disabled={!n || !!busy} onClick={startSale} style={{ padding: '10px 14px', display: 'inline-flex', gap: 6, alignItems: 'center' }}>
          {spin('sale') || <Tag size={14} />} Start sale
        </button>
        <div className="ink-faint" style={{ fontSize: '0.7rem', marginBottom: 10, flex: '1 1 180px' }}>
          Sale: buyers see the price cut with the old price crossed out. Needs an eBay Store.
        </div>
      </div>
      {open.length > 0 && (
        <div style={{ display: 'grid', gap: 6 }}>
          {open.map((s) => (
            <div key={s.id} style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', fontSize: '0.8rem', padding: '8px 10px', border: '1px solid var(--line-soft)', borderRadius: 8 }}>
              <Tag size={14} className="accent-green" />
              <strong>{s.pct}% off</strong>
              <span className="ink-dim">{plural(s.listings, 'listing')} · {s.status === 'scheduled' ? `starts ${time(s.starts_at)}` : 'running'} · ends {time(s.ends_at)}</span>
              <button className="btn-ghost" style={{ marginLeft: 'auto', padding: '4px 10px', fontSize: '0.75rem', display: 'inline-flex', gap: 4, alignItems: 'center' }}
                disabled={!!busy} onClick={() => endSale(s)}>{spin(`end:${s.id}`) || <X size={12} />} End sale</button>
            </div>
          ))}
        </div>
      )}
      </>}
    </div>
  );
}

// Small labels for a listing row.
export function PromoBadges({ listing }) {
  if (listing.promoRate == null && !listing.sale && !listing.shipDeal) return null;
  return (
    <>
      {listing.promoRate != null && <span className="accent-green" title="Promoted Listings ad rate">Ad {listing.promoRate}%</span>}
      {listing.sale && <span className="accent-green" title="On sale on eBay">Sale {listing.sale.pct}% · ends {day(listing.sale.endsAt)}</span>}
      {listing.shipDeal && <span className="accent-green" title="Combined-shipping discount confirmed on eBay">{listing.shipDeal.promo ? 'Ship deal' : 'Combined ship'}</span>}
    </>
  );
}
