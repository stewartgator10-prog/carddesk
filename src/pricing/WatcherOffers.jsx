// Offers to interested buyers (watchers and cart adds), from the Repricer's promotions panel.
// Finds the listings eBay says have interested buyers, lets the seller pick them and a % off (or a
// price per listing), and sends after an in-page yes. The listing price itself never changes.
import React, { useState } from 'react';
import { Eye, Loader, Send } from 'lucide-react';
import { askConfirm } from '../lib/dialog.jsx';
import { money } from './pricingLogic.js';
import { promoCall } from './promoApi.js';

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const ago = (iso) => { const h = Math.round((Date.now() - Date.parse(iso)) / 3600000); return h < 24 ? `${Math.max(h, 1)}h ago` : `${Math.round(h / 24)}d ago`; };

export default function WatcherOffers({ demo, notify }) {
  const [data, setData] = useState(null);       // { listings }
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [picked, setPicked] = useState(new Set());
  const [pct, setPct] = useState('10');
  const [prices, setPrices] = useState({});      // itemId -> price override
  const [message, setMessage] = useState('Thanks for watching! Here\'s a better price, good for the next 2 days.');
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState({});          // itemId -> result

  async function find() {
    setLoading(true); setError(null);
    try {
      const d = await promoCall(null, 'watchers');
      setData(d);
      setPicked(new Set(d.listings.filter((l) => l.buy_it_now && !l.last_offer?.open).map((l) => l.item_id)));
    } catch (e) { setError(e.message); } finally { setLoading(false); }
  }

  const list = data?.listings || [];
  const chosen = list.filter((l) => picked.has(l.item_id));
  const offerFor = (l) => {
    const p = prices[l.item_id];
    if (p !== undefined && p !== '') return { price: Number(p), label: money(Number(p)) };
    const n = Number(pct);
    return { pct: n, label: l.price ? `${money(Math.round(l.price * (1 - n / 100) * 100) / 100)} (${n}% off)` : `${n}% off` };
  };

  async function send() {
    const n = Number(pct);
    if (chosen.some((l) => prices[l.item_id] === undefined || prices[l.item_id] === '') && (!Number.isInteger(n) || n < 5 || n > 80)) { notify('The offer must be a whole percent from 5% to 80% off.'); return; }
    if (chosen.length > 25) { notify('Up to 25 listings at a time.'); return; }
    const lines = chosen.slice(0, 8).map((l) => `• ${l.title || l.item_id}: ${offerFor(l).label}`).join('\n');
    const ok = await askConfirm(`${demo ? 'Demo: nothing is sent to eBay.\n\n' : ''}Send an offer to everyone watching ${plural(chosen.length, 'listing')}?\n\n${lines}${chosen.length > 8 ? `\n…and ${chosen.length - 8} more` : ''}\n\n`
      + `Offers last 2 days. Your listing prices don't change.${message.trim() ? `\n\nMessage: "${message.trim()}"` : ''}`,
    { title: 'Offer to watchers', confirmLabel: `Send ${plural(chosen.length, 'offer')}` });
    if (!ok) return;
    setSending(true);
    try {
      const r = await promoCall({ action: 'send_offers', message, offers: chosen.map((l) => ({ itemId: l.item_id, ...(offerFor(l).price != null ? { price: offerFor(l).price } : { pct: n }) })) });
      setSent(Object.fromEntries(r.results.map((x) => [x.item_id, x])));
      const bad = r.results.filter((x) => !x.ok);
      notify(`${demo ? 'Demo: ' : ''}Offers sent on ${plural(r.sent, 'listing')} to ${plural(r.buyers, 'buyer')}.${bad.length ? ` ${bad.length} not sent: ${[...new Set(bad.map((x) => x.error))].slice(0, 2).join(' · ')}` : ''}`);
      setPicked(new Set());
      if (!demo) find();
    } catch (e) { notify(`Offers not sent: ${e.message}`); } finally { setSending(false); }
  }

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div className="ink-faint" style={{ fontSize: '0.75rem' }}>
        Send a private offer to buyers watching your cards (or holding them in their cart). Your listed price stays the same; eBay keeps each offer open for 2 days.
      </div>
      {!data && (
        <button className="btn-primary" onClick={find} disabled={loading} style={{ padding: '10px 14px', display: 'inline-flex', gap: 6, alignItems: 'center', justifySelf: 'start' }}>
          {loading ? <Loader size={14} className="spin" /> : <Eye size={14} />} Find watched listings
        </button>
      )}
      {error && <div className="accent-red" role="alert" style={{ fontSize: '0.8rem' }}>{error}</div>}
      {data && list.length === 0 && <div className="ink-dim" style={{ fontSize: '0.8rem' }}>No listings have interested buyers right now. Check back after your cards get some watchers.</div>}
      {list.length > 0 && (
        <>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div style={{ width: 120 }}><label htmlFor="offer-pct">Offer % off</label>
              <input id="offer-pct" className="bg-input" type="number" step="1" min="5" max="80" value={pct} onChange={(e) => setPct(e.target.value)} /></div>
            <div style={{ flex: '1 1 240px' }}><label htmlFor="offer-msg">Message to buyers (optional)</label>
              <input id="offer-msg" className="bg-input" maxLength={2000} value={message} onChange={(e) => setMessage(e.target.value)} /></div>
          </div>
          <div style={{ display: 'grid', gap: 6 }} role="list" aria-label="Watched listings">
            {list.map((l) => {
              const last = l.last_offer, res = sent[l.item_id];
              return (
                <div key={l.item_id} role="listitem" style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', gap: 10, alignItems: 'center', padding: '8px 10px', border: '1px solid var(--line-soft)', borderRadius: 8, fontSize: '0.8rem', opacity: l.buy_it_now ? 1 : 0.5 }}>
                  <input type="checkbox" style={{ width: 'auto' }} disabled={!l.buy_it_now} aria-label={`Offer on ${l.title || l.item_id}`}
                    checked={picked.has(l.item_id)} onChange={(e) => setPicked((s) => { const n = new Set(s); e.target.checked ? n.add(l.item_id) : n.delete(l.item_id); return n; })} />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={l.title || ''}>{l.title || `Listing ${l.item_id}`}</div>
                    <div className="ink-faint" style={{ fontSize: '0.7rem', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      {l.price != null && <span>{money(l.price)}</span>}
                      {l.watchers != null && <span>{plural(l.watchers, 'watcher')}</span>}
                      {l.on_sale && <span className="accent-green">on sale {l.on_sale}%</span>}
                      {last && <span className={last.open ? 'accent-amber' : ''}>{last.open ? 'offer open' : 'last offer'}: {last.pct != null ? `${last.pct}% off` : money(last.price)} to {plural(last.buyers, 'buyer')}, {ago(last.sent_at)}</span>}
                      {!l.buy_it_now && <span>auction</span>}
                      {res && <span className={res.ok ? 'accent-green' : 'accent-red'}>{res.ok ? `sent to ${plural(res.buyers, 'buyer')}` : res.error}</span>}
                    </div>
                  </div>
                  <input className="bg-input" type="number" step="0.01" min="0.99" aria-label={`Offer price for ${l.title || l.item_id}`} placeholder={l.price ? (l.price * (1 - (Number(pct) || 0) / 100)).toFixed(2) : '$'}
                    value={prices[l.item_id] ?? ''} onChange={(e) => setPrices((p) => ({ ...p, [l.item_id]: e.target.value }))} style={{ width: 86, padding: '6px 8px' }} />
                </div>
              );
            })}
          </div>
          <div className="ink-faint" style={{ fontSize: '0.7rem' }}>The price box overrides the % for that card. Listings with an open offer start unticked.</div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <button className="btn-primary" disabled={!chosen.length || sending} onClick={send} style={{ padding: '10px 14px', display: 'inline-flex', gap: 6, alignItems: 'center' }}>
              {sending ? <Loader size={14} className="spin" /> : <Send size={14} />} Send {chosen.length ? plural(chosen.length, 'offer') : 'offers'}
            </button>
            <button className="btn-ghost" onClick={find} disabled={loading} style={{ padding: '10px 14px', fontSize: '0.8rem' }}>{loading ? <Loader size={14} className="spin" /> : 'Refresh'}</button>
          </div>
        </>
      )}
    </div>
  );
}
