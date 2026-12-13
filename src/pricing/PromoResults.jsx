// Which sales came from which promotion: discounts and sales, offers to watchers, Promoted Listings,
// or nothing. Built from the orders synced in Profit, plus eBay's own numbers per discount.
import React, { useEffect, useState } from 'react';
import { Loader } from 'lucide-react';
import { money } from './pricingLogic.js';
import { promoCall } from './promoApi.js';

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const TYPE = { MARKDOWN_SALE: 'Sale', ORDER_DISCOUNT: 'Order discount', VOLUME_DISCOUNT: 'Volume pricing', CODED_COUPON: 'Coupon' };

export default function PromoResults({ demo }) {
  const [days, setDays] = useState('30');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let live = true;
    setLoading(true); setError(null);
    promoCall(null, 'results', { days }).then((d) => live && setData(d)).catch((e) => live && setError(e.message)).finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [days, demo]);

  const top = data?.groups?.length ? Math.max(...data.groups.map((g) => g.revenue), 1) : 1;
  return (
    <div style={{ display: 'grid', gap: 12 }} aria-label="Promotion results">
      <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <div style={{ width: 150 }}><label htmlFor="res-days">Period</label>
          <select id="res-days" className="bg-input" value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option><option value="365">Last 12 months</option>
          </select></div>
        {loading && <Loader size={14} className="spin" style={{ marginBottom: 12 }} />}
        {data && <div className="ink-dim" style={{ fontSize: '0.8rem', marginBottom: 10 }}>
          {plural(data.sales, 'sale')} · {money(data.revenue)} · <strong>{data.promoted_share}%</strong> of sales came with a promotion
        </div>}
      </div>
      {error && <div className="accent-red" role="alert" style={{ fontSize: '0.8rem' }}>{error}</div>}
      {data && data.sales === 0 && <div className="ink-dim" style={{ fontSize: '0.8rem' }}>No eBay sales in this period yet. Sales show up here after you sync orders in Profit.</div>}
      {data && data.groups.length > 0 && (
        <div style={{ display: 'grid', gap: 8 }} role="table" aria-label="Sales by promotion">
          {data.groups.map((g) => (
            <div key={g.key} role="row" style={{ display: 'grid', gap: 4, padding: '8px 10px', border: '1px solid var(--line-soft)', borderRadius: 8, fontSize: '0.8rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <strong role="rowheader" className={g.kind === 'none' ? 'ink-dim' : ''}>{g.label}</strong>
                <span role="cell">{plural(g.sales, 'sale')} · <strong>{money(g.revenue)}</strong></span>
              </div>
              <div aria-hidden="true" style={{ height: 6, borderRadius: 3, background: 'var(--line-soft)' }}>
                <div style={{ width: `${Math.round((g.revenue / top) * 100)}%`, height: '100%', borderRadius: 3, background: g.kind === 'none' ? 'var(--ink-faint, #aaa)' : 'var(--leaf, #3a7)' }} />
              </div>
              <div role="cell" className="ink-faint" style={{ fontSize: '0.7rem', display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                <span>avg {money(g.avg_sale)}</span>
                {g.discount > 0 && <span>discount given {money(g.discount)}</span>}
                {g.ad_fees > 0 && <span>ad fees {money(g.ad_fees)}</span>}
              </div>
            </div>
          ))}
        </div>
      )}
      {data?.offers_sent?.listings > 0 && <div className="ink-faint" style={{ fontSize: '0.75rem' }}>Offers to watchers sent in this period: {plural(data.offers_sent.listings, 'listing')}, {plural(data.offers_sent.buyers, 'buyer')}.</div>}
      {data?.ebay?.promotions?.length > 0 && (
        <div style={{ display: 'grid', gap: 6 }}>
          <div className="ink-dim" style={{ fontSize: '0.75rem' }}>EBAY'S NUMBERS PER DISCOUNT (all time)</div>
          {data.ebay.promotions.map((p) => (
            <div key={p.id} style={{ fontSize: '0.78rem', display: 'flex', gap: 10, flexWrap: 'wrap', padding: '6px 10px', border: '1px solid var(--line-soft)', borderRadius: 8 }}>
              <strong>{TYPE[p.type] || p.type}</strong>
              <span>{plural(p.orders, 'order')} · {money(p.sales)}</span>
              {p.discount > 0 && <span className="ink-faint">discount {money(p.discount)}</span>}
              {p.lift_pct != null && <span className={p.lift_pct >= 0 ? 'accent-green' : 'accent-red'}>sales lift {p.lift_pct}%</span>}
            </div>
          ))}
        </div>
      )}
      {data?.ebay?.note && <div className="ink-faint" style={{ fontSize: '0.7rem' }}>{data.ebay.note}</div>}
      <div className="ink-faint" style={{ fontSize: '0.7rem' }}>
        Each sale counts once: a discount or sale eBay applied first, then an offer to watchers it sold under, then Promoted Listings (eBay charged an ad fee).
        {data?.orders_synced_at ? ` Orders synced ${new Date(data.orders_synced_at).toLocaleString()}.` : ' Sync orders in Profit to fill this in.'}
      </div>
    </div>
  );
}
