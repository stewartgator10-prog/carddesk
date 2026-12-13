// The promotion builder (Repricer → promotions panel → "Discounts & coupons"): every eBay discount
// type with targeting and dates, plus every promotion on the account with pause / resume / end.
// The server checks and summarizes first (preview), the seller confirms that summary, then it's sent.
import React, { useEffect, useState } from 'react';
import { Loader, Pause, Play, Plus, Square, Trash2 } from 'lucide-react';
import { askConfirm } from '../lib/dialog.jsx';
import { promoCall } from './promoApi.js';
import { MIN_AMOUNTS, AMOUNTS_OFF, QUANTITIES, CATEGORIES, TYPE_LABEL } from '../../netlify/lib/ebay-discounts.js';

const KIND = [
  ['order', 'Order discount', 'Spend $X or buy N items, get % or $ off the order'],
  ['bogo', 'Buy X, get Y', 'Buy 2, get 1 free (or at % off)'],
  ['volume', 'Volume pricing', 'Buy 2 get 5% off, 3 get 10%, 4+ get 15%'],
  ['coupon', 'Coupon', 'A code: shown on your listings, or private to share'],
  ['sale', 'Sale', '% or $ off the price, old price crossed out'],
];
const local = (ms) => { const d = new Date(ms); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
const STATUS = { RUNNING: 'Running', SCHEDULED: 'Scheduled', PAUSED: 'Paused', ENDED: 'Ended', DRAFT: 'Draft' };
const field = { display: 'grid', gap: 4 };
const row = { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' };

export default function PromotionBuilder({ selected, demo, notify }) {
  const [list, setList] = useState(null);
  const [listErr, setListErr] = useState(null);
  const [busy, setBusy] = useState(null);
  const [open, setOpen] = useState(false);
  const [f, setF] = useState(() => ({
    kind: 'order', offType: 'pct', pct: '10', amount: '5', minType: 'amount', minAmount: '50', minQty: '2',
    buy: '2', get: '1', getPct: '100', tiers: ['5', '10', '15'],
    code: '', isPublic: true, budget: '500', maxDiscount: '', perBuyer: '1',
    target: 'all', category: 'ccg', minPrice: '', maxPrice: '', excludeOver: '', excludePicked: false,
    starts: local(Date.now()), ends: local(Date.now() + 7 * 86400000), name: '', tagline: '',
  }));
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));
  const picked = [...selected];

  async function load() {
    setListErr(null);
    try { setList((await promoCall(null, 'promotions')).promotions || []); } catch (e) { setListErr(e.message); }
  }
  useEffect(() => { load(); }, [demo]);
  useEffect(() => { if (f.kind === 'sale' && f.target === 'all') setF((x) => ({ ...x, target: picked.length ? 'picked' : 'rule' })); }, [f.kind]);

  function spec() {
    const off = f.offType === 'pct' ? { pct: Number(f.pct) } : { amount: Number(f.amount) };
    const min = f.minType === 'amount' ? { amount: Number(f.minAmount) } : f.minType === 'quantity' ? { quantity: Number(f.minQty) } : { quantity: 1 };
    const target = {
      type: f.target === 'picked' ? 'listings' : f.target, itemIds: f.target === 'picked' ? picked : undefined,
      category: f.category, minPrice: f.minPrice, maxPrice: f.maxPrice,
      excludeOver: f.target !== 'picked' ? f.excludeOver : '', exclude: f.target !== 'picked' && f.excludePicked ? picked : [],
    };
    return {
      kind: f.kind, off, min, buy: Number(f.buy), get: Number(f.get), pct: Number(f.getPct),
      tiers: f.tiers.map((p, i) => ({ qty: i + 2, pct: Number(p) })).filter((t) => t.pct > 0),
      code: f.code, public: f.isPublic, budget: Number(f.budget), maxDiscount: f.maxDiscount, perBuyer: f.perBuyer,
      target, startsAt: new Date(f.starts).toISOString(), endsAt: new Date(f.ends).toISOString(), name: f.name, tagline: f.tagline,
    };
  }

  async function create() {
    setBusy('create');
    try {
      const s = spec();
      const p = await promoCall({ action: 'create_promotion', spec: s, preview: true });
      const skipped = p.refused?.length ? `\n\n${p.refused.length} chosen listing${p.refused.length === 1 ? ' is' : 's are'} no longer live and will be left out.` : '';
      const ok = await askConfirm(`${demo ? 'Demo: nothing is sent to eBay.\n\n' : ''}${p.summary}${skipped}\n\nCreate this promotion on eBay?`, { title: 'New promotion', confirmLabel: 'Create promotion' });
      if (!ok) return;
      const r = await promoCall({ action: 'create_promotion', spec: s });
      notify(`${demo ? 'Demo: ' : ''}Promotion created. ${r.summary}`);
      setOpen(false);
      load();
    } catch (e) { notify(`Promotion not created: ${e.message}`); } finally { setBusy(null); }
  }

  async function change(p, action) {
    const words = { pause: 'Pause', resume: 'Resume', end: p.status === 'SCHEDULED' ? 'Cancel' : 'End', delete: 'Delete' }[action];
    const ok = await askConfirm(`${words} "${p.name || p.type_label}"?${action === 'end' && p.status !== 'SCHEDULED' ? ' It stops in about 5 minutes (a sale lasts at least 24 hours from its start).' : ''}`,
      { title: `${words} promotion`, confirmLabel: words, danger: action === 'end' || action === 'delete' });
    if (!ok) return;
    setBusy(`${p.id}:${action}`);
    try {
      const r = await promoCall({ action: 'change_promotion', id: p.id, type: p.type, do: action });
      const done = { Pause: 'Paused', Resume: 'Resumed', End: 'Ending in about 5 minutes', Cancel: 'Cancelled', Delete: 'Deleted' }[words];
      notify(`${demo ? 'Demo: ' : ''}${done}: ${p.name || p.type_label}.${r.note ? ` ${r.note[0].toUpperCase()}${r.note.slice(1)}.` : ''}`);
      load();
    } catch (e) { notify(`Not changed: ${e.message}`); } finally { setBusy(null); }
  }

  const kind = f.kind;
  const offInputs = (
    <div style={row}>
      <div style={field}><label htmlFor="pb-offtype">Discount</label>
        <select id="pb-offtype" className="bg-input" value={f.offType} onChange={set('offType')} style={{ width: 120 }}><option value="pct">% off</option><option value="amt">$ off</option></select></div>
      {f.offType === 'pct'
        ? <div style={field}><label htmlFor="pb-pct">Percent</label><input id="pb-pct" className="bg-input" type="number" min="5" max="80" step="1" value={f.pct} onChange={set('pct')} style={{ width: 100 }} /></div>
        : <div style={field}><label htmlFor="pb-amt">Dollars</label>
            {kind === 'sale'
              ? <input id="pb-amt" className="bg-input" type="number" min="5" max="100" step="1" value={f.amount} onChange={set('amount')} style={{ width: 100 }} />
              : <select id="pb-amt" className="bg-input" value={f.amount} onChange={set('amount')} style={{ width: 100 }}>{AMOUNTS_OFF.map((a) => <option key={a} value={a}>${a}</option>)}</select>}</div>}
    </div>
  );
  const minInputs = (
    <div style={row}>
      <div style={field}><label htmlFor="pb-mintype">When the buyer</label>
        <select id="pb-mintype" className="bg-input" value={f.minType} onChange={set('minType')} style={{ width: 170 }}>
          <option value="amount">spends at least</option><option value="quantity">buys at least</option>{kind === 'coupon' && <option value="none">any order</option>}
        </select></div>
      {f.minType === 'amount' && <div style={field}><label htmlFor="pb-minamt">Amount</label>
        <select id="pb-minamt" className="bg-input" value={f.minAmount} onChange={set('minAmount')} style={{ width: 100 }}>{MIN_AMOUNTS.map((a) => <option key={a} value={a}>${a}</option>)}</select></div>}
      {f.minType === 'quantity' && <div style={field}><label htmlFor="pb-minqty">Items</label>
        <select id="pb-minqty" className="bg-input" value={f.minQty} onChange={set('minQty')} style={{ width: 90 }}>{QUANTITIES.filter((q) => q > 1).map((q) => <option key={q} value={q}>{q}</option>)}</select></div>}
    </div>
  );

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <div className="ink-faint" style={{ fontSize: '0.75rem', flex: '1 1 200px' }}>Order discounts, buy X get Y, volume pricing, coupons and sales, on any of your listings, with start and end dates. Most of these need an eBay Store.</div>
        {!open && <button className="btn-primary" onClick={() => setOpen(true)} style={{ padding: '10px 14px', display: 'inline-flex', gap: 6, alignItems: 'center' }}><Plus size={14} /> New promotion</button>}
      </div>

      {open && (
        <form aria-label="New promotion" onSubmit={(e) => { e.preventDefault(); create(); }} style={{ display: 'grid', gap: 12, padding: 12, border: '1px solid var(--line)', borderRadius: 10 }}>
          <div role="radiogroup" aria-label="Promotion type" style={{ display: 'grid', gap: 6, gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))' }}>
            {KIND.map(([k, label, hint]) => (
              <label key={k} style={{ display: 'grid', gap: 2, padding: '8px 10px', border: `1px solid ${kind === k ? 'var(--ink)' : 'var(--line-soft)'}`, borderRadius: 8, cursor: 'pointer', textTransform: 'none', letterSpacing: 0, color: 'var(--ink)' }}>
                <span style={{ display: 'flex', gap: 6, alignItems: 'center', fontWeight: 700, fontSize: '0.82rem' }}><input type="radio" name="pb-kind" value={k} checked={kind === k} onChange={set('kind')} style={{ width: 'auto' }} />{label}</span>
                <span className="ink-faint" style={{ fontSize: '0.7rem' }}>{hint}</span>
              </label>
            ))}
          </div>

          {kind === 'order' && <>{offInputs}{minInputs}</>}
          {kind === 'bogo' && (
            <div style={row}>
              <div style={field}><label htmlFor="pb-buy">Buy</label><select id="pb-buy" className="bg-input" value={f.buy} onChange={set('buy')} style={{ width: 80 }}>{QUANTITIES.filter((q) => q <= 20).map((q) => <option key={q} value={q}>{q}</option>)}</select></div>
              <div style={field}><label htmlFor="pb-get">Get</label><select id="pb-get" className="bg-input" value={f.get} onChange={set('get')} style={{ width: 80 }}>{[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((q) => <option key={q} value={q}>{q}</option>)}</select></div>
              <div style={field}><label htmlFor="pb-getpct">At % off (100 = free)</label><input id="pb-getpct" className="bg-input" type="number" min="5" max="100" step="1" value={f.getPct} onChange={set('getPct')} style={{ width: 120 }} /></div>
            </div>
          )}
          {kind === 'volume' && (
            <div style={row}>
              {f.tiers.map((p, i) => (
                <div key={i} style={field}><label htmlFor={`pb-tier${i}`}>Buy {i + 2}{i === 2 ? '+' : ''}: % off</label>
                  <input id={`pb-tier${i}`} className="bg-input" type="number" min="0" max="80" step="1" value={p} style={{ width: 110 }}
                    onChange={(e) => setF((x) => ({ ...x, tiers: x.tiers.map((t, j) => (j === i ? e.target.value : t)) }))} /></div>
              ))}
              <div className="ink-faint" style={{ fontSize: '0.7rem', marginBottom: 10 }}>Leave a step at 0 to drop it.</div>
            </div>
          )}
          {kind === 'coupon' && <>
            <div style={row}>
              <div style={field}><label htmlFor="pb-code">Coupon code</label><input id="pb-code" className="bg-input" maxLength={15} placeholder="JAXSAVE10" value={f.code} onChange={(e) => setF((x) => ({ ...x, code: e.target.value.toUpperCase() }))} style={{ width: 150 }} /></div>
              <label style={{ display: 'flex', gap: 6, alignItems: 'center', textTransform: 'none', letterSpacing: 0, fontSize: '0.8rem', color: 'var(--ink)', marginBottom: 10 }}>
                <input type="checkbox" checked={f.isPublic} onChange={set('isPublic')} style={{ width: 'auto' }} /> Show the code on my listings
              </label>
            </div>
            {offInputs}{minInputs}
            <div style={row}>
              <div style={field}><label htmlFor="pb-budget">Budget $ (total discount)</label><input id="pb-budget" className="bg-input" type="number" min="100" step="1" value={f.budget} onChange={set('budget')} style={{ width: 130 }} /></div>
              <div style={field}><label htmlFor="pb-cap">Most off per order $</label><input id="pb-cap" className="bg-input" type="number" min="1" max="1000" step="1" placeholder="no limit" value={f.maxDiscount} onChange={set('maxDiscount')} style={{ width: 130 }} /></div>
              <div style={field}><label htmlFor="pb-uses">Uses per buyer</label><input id="pb-uses" className="bg-input" type="number" min="1" max="10" step="1" value={f.perBuyer} onChange={set('perBuyer')} style={{ width: 100 }} /></div>
            </div>
          </>}
          {kind === 'sale' && offInputs}

          <fieldset style={{ border: 'none', padding: 0, margin: 0, display: 'grid', gap: 8 }}>
            <legend style={{ fontSize: '0.75rem', fontWeight: 700, marginBottom: 6 }}>WHICH LISTINGS</legend>
            <div style={row}>
              <div style={field}><label htmlFor="pb-target">Applies to</label>
                <select id="pb-target" className="bg-input" value={f.target} onChange={set('target')} style={{ width: 230 }}>
                  {kind !== 'sale' && <option value="all">All my listings</option>}
                  <option value="picked">The {picked.length} ticked listing{picked.length === 1 ? '' : 's'}</option>
                  <option value="rule">A category and price range</option>
                </select></div>
              {f.target === 'rule' && <>
                <div style={field}><label htmlFor="pb-cat">Category</label>
                  <select id="pb-cat" className="bg-input" value={f.category} onChange={set('category')} style={{ width: 200 }}>{Object.entries(CATEGORIES).map(([k, c]) => <option key={k} value={k}>{c.label}</option>)}</select></div>
                <div style={field}><label htmlFor="pb-minp">From $</label><input id="pb-minp" className="bg-input" type="number" min="0" step="0.01" value={f.minPrice} onChange={set('minPrice')} style={{ width: 90 }} /></div>
                <div style={field}><label htmlFor="pb-maxp">Up to $</label><input id="pb-maxp" className="bg-input" type="number" min="0" step="0.01" value={f.maxPrice} onChange={set('maxPrice')} style={{ width: 90 }} /></div>
              </>}
            </div>
            {f.target !== 'picked' && (
              <div style={row}>
                <div style={field}><label htmlFor="pb-exover">Leave out cards over $</label><input id="pb-exover" className="bg-input" type="number" min="0" step="0.01" placeholder="none" value={f.excludeOver} onChange={set('excludeOver')} style={{ width: 120 }} /></div>
                {picked.length > 0 && <label style={{ display: 'flex', gap: 6, alignItems: 'center', textTransform: 'none', letterSpacing: 0, fontSize: '0.8rem', color: 'var(--ink)', marginBottom: 10 }}>
                  <input type="checkbox" checked={f.excludePicked} onChange={set('excludePicked')} style={{ width: 'auto' }} /> Leave out the {picked.length} ticked</label>}
                <div className="ink-faint" style={{ fontSize: '0.7rem', marginBottom: 10, flex: '1 1 160px' }}>eBay can leave out up to 100 listings.</div>
              </div>
            )}
          </fieldset>

          <div style={row}>
            <div style={field}><label htmlFor="pb-start">Starts</label><input id="pb-start" className="bg-input" type="datetime-local" value={f.starts} onChange={set("starts")} style={{ width: 240 }} /></div>
            <div style={field}><label htmlFor="pb-end">Ends</label><input id="pb-end" className="bg-input" type="datetime-local" value={f.ends} onChange={set("ends")} style={{ width: 240 }} /></div>
          </div>
          <div style={row}>
            <div style={{ ...field, flex: '1 1 200px' }}><label htmlFor="pb-name">Name (only you see it)</label><input id="pb-name" className="bg-input" maxLength={90} placeholder="Holiday spend $50 deal" value={f.name} onChange={set('name')} /></div>
            <div style={{ ...field, flex: '1 1 200px' }}><label htmlFor="pb-tag">Tag line buyers see</label><input id="pb-tag" className="bg-input" maxLength={50} placeholder="Made from the deal if blank" value={f.tagline} onChange={set('tagline')} /></div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="submit" className="btn-primary" disabled={!!busy || (f.target === 'picked' && !picked.length)} style={{ padding: '10px 14px', display: 'inline-flex', gap: 6, alignItems: 'center' }}>
              {busy === 'create' && <Loader size={14} className="spin" />} Review and create
            </button>
            <button type="button" className="btn-ghost" onClick={() => setOpen(false)} style={{ padding: '10px 14px', fontSize: '0.8rem' }}>Cancel</button>
          </div>
        </form>
      )}

      <div style={{ display: 'grid', gap: 6 }} role="list" aria-label="Your promotions">
        <div className="ink-dim" style={{ fontSize: '0.75rem' }}>YOUR PROMOTIONS {list && `· ${list.filter((p) => p.status !== 'ENDED').length} active or scheduled`}</div>
        {listErr && <div className="accent-red" role="alert" style={{ fontSize: '0.8rem' }}>{listErr}</div>}
        {!list && !listErr && <Loader size={14} className="spin" />}
        {list && list.length === 0 && <div className="ink-faint" style={{ fontSize: '0.8rem' }}>No promotions on your eBay account yet.</div>}
        {list && list.map((p) => {
          const b = (a) => busy === `${p.id}:${a}`;
          const btn = { padding: '4px 10px', fontSize: '0.75rem', display: 'inline-flex', gap: 4, alignItems: 'center' };
          return (
            <div key={p.id} role="listitem" style={{ display: 'grid', gap: 4, padding: '8px 10px', border: '1px solid var(--line-soft)', borderRadius: 8, fontSize: '0.8rem', opacity: p.status === 'ENDED' ? 0.6 : 1 }}>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'baseline' }}>
                <strong>{p.name || p.type_label}</strong>
                <span className="ink-faint">{TYPE_LABEL[p.type] || p.type}{p.coupon_code ? ` · ${p.coupon_code}` : ''}</span>
                <span className={p.status === 'RUNNING' ? 'accent-green' : p.status === 'PAUSED' ? 'accent-amber' : 'ink-dim'} style={{ marginLeft: 'auto', fontWeight: 700 }}>{STATUS[p.status] || p.status}</span>
              </div>
              {(p.summary || p.tagline) && <div className="ink-dim" style={{ fontSize: '0.72rem' }}>{p.summary || p.tagline}</div>}
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <span className="ink-faint" style={{ fontSize: '0.7rem' }}>{when(p.starts_at)} – {when(p.ends_at)}{p.made_in_carddesk ? '' : ' · made in Seller Hub'}</span>
                <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                  {p.status === 'RUNNING' && p.type !== 'MARKDOWN_SALE' && <button className="btn-ghost" style={btn} disabled={!!busy} onClick={() => change(p, 'pause')}>{b('pause') ? <Loader size={11} className="spin" /> : <Pause size={11} />} Pause</button>}
                  {p.status === 'PAUSED' && <button className="btn-ghost" style={btn} disabled={!!busy} onClick={() => change(p, 'resume')}>{b('resume') ? <Loader size={11} className="spin" /> : <Play size={11} />} Resume</button>}
                  {['RUNNING', 'PAUSED', 'SCHEDULED'].includes(p.status) && <button className="btn-ghost" style={btn} disabled={!!busy} onClick={() => change(p, 'end')}>{b('end') ? <Loader size={11} className="spin" /> : <Square size={11} />} {p.status === 'SCHEDULED' ? 'Cancel' : 'End'}</button>}
                  {['DRAFT', 'ENDED'].includes(p.status) && <button className="btn-ghost" style={btn} disabled={!!busy} onClick={() => change(p, 'delete')}>{b('delete') ? <Loader size={11} className="spin" /> : <Trash2 size={11} />} Delete</button>}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
