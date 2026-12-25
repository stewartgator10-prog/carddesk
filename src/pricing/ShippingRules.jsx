// Combined shipping (Repricer → promotions panel → "Combined shipping"): the seller's eBay
// shipping-discount rules, how long buyers have to combine purchases, and which listings use
// which rule. Every change is summarized and confirmed first; listings go 25 at a time and are
// read back from eBay, which stops early if eBay keeps the shipping policy's own setting.
import React, { useEffect, useState } from 'react';
import { Loader, Plus, Trash2, Truck } from 'lucide-react';
import { askConfirm } from '../lib/dialog.jsx';
import { promoCall } from './promoApi.js';

const KINDS = [
  ['each_extra_ships_for', 'Flat-rate', 'Each extra card ships for $X ($0 = free)'],
  ['each_extra_off', 'Flat-rate', '$X off shipping for each extra card'],
  ['each_extra_pct_off', 'Flat-rate', 'N% off shipping for each extra card'],
  ['combine_weight', 'Calculated', 'Weigh the order as one package (buyer pays shipping once)'],
  ['weight_off', 'Calculated', 'Take N oz off the weight of each extra card'],
  ['promo_spend', 'Promotional', 'Free (or $X) shipping when the buyer spends $Y'],
  ['promo_items', 'Promotional', 'Free (or $X) shipping when the buyer buys N+ cards'],
  ['promo_cap', 'Promotional', 'Shipping never costs more than $X per order'],
];
const DAYS = [0, 3, 5, 7, 14, 30];
const field = { display: 'grid', gap: 4 };
const radio = { width: 'auto', flex: '0 0 auto', margin: '3px 0 0' };
const row = { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' };
const box = { display: 'grid', gap: 10, padding: 12, border: '1px solid var(--line-soft)', borderRadius: 10 };
const usd = (n) => (n == null ? '' : `$${Number(n).toFixed(2).replace(/\.00$/, '')}`);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

export default function ShippingRules({ selected, demo, notify }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(null);
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ kind: 'each_extra_ships_for', amount: '0', pct: '50', ounces: '1', cost: '0', orderAmount: '25', itemCount: '3', name: '' });
  const [days, setDays] = useState('');
  const [who, setWho] = useState('picked');
  const [flat, setFlat] = useState('');
  const [calc, setCalc] = useState('');
  const [promo, setPromo] = useState('');
  const [last, setLast] = useState(null);
  const [problem, setProblem] = useState(null);   // eBay's refusal, shown where the seller tapped until the next try
  const set = (k, fn = setF) => (e) => fn((x) => ({ ...x, [k]: e.target.value }));
  const picked = [...selected];

  async function load() {
    setErr(null);
    try {
      const d = await promoCall(null, 'shipping');
      setData(d); setDays(String(d.rules?.combine_days ?? 0));
      if (!picked.length && d.groups?.[0]) setWho(d.groups[0].key);
    } catch (e) { setErr(e.message); }
  }
  useEffect(() => { load(); }, [demo]);

  const rules = data?.rules || { flat: [], calculated: [], promo: null };
  const groups = data?.groups || [];
  const demoNote = demo ? 'Demo: nothing is sent to eBay.\n\n' : '';

  async function save(rule, title, label) {
    setBusy(title); setProblem(null);
    try {
      const p = await promoCall({ action: 'save_shipping_rule', rule, preview: true });
      const ok = await askConfirm(`${demoNote}${p.summary}\n\nThis changes your eBay account: every listing that uses this rule follows it.`, { title, confirmLabel: label, danger: rule.action === 'delete' });
      if (!ok) return;
      const r = await promoCall({ action: 'save_shipping_rule', rule });
      notify(`${demo ? 'Demo: ' : ''}Saved. ${r.summary}`);
      if (r.rules) setData((d) => ({ ...d, rules: r.rules }));
      setAdding(false);
    } catch (e) {
      setProblem(`${rule.action === 'delete' ? 'Not deleted' : 'Not saved'}: ${e.message}`);
      notify(`Shipping rule not saved: ${e.message}`);
    } finally { setBusy(null); }
  }

  function addRule() {
    const n = (v) => (v === '' ? undefined : Number(v));
    const action = f.kind.startsWith('promo_') && rules.promo ? 'update' : 'add';
    save({ kind: f.kind, action, name: f.name || undefined, amount: n(f.amount), pct: n(f.pct), ounces: n(f.ounces), cost: n(f.cost), orderAmount: n(f.orderAmount), itemCount: n(f.itemCount) },
      action === 'update' ? 'Replace promotional rule' : 'New shipping rule', 'Save rule');
  }

  const target = who === 'picked' ? { label: plural(picked.length, 'ticked listing'), short: plural(picked.length, 'listing'), ids: picked } : (() => {
    const g = groups.find((x) => x.key === who);
    return g ? { label: `${plural(g.count, 'listing')} on "${g.name}"`, short: plural(g.count, 'listing'), ids: g.item_ids } : { label: 'no listings', short: '0 listings', ids: [] };
  })();
  const ruleName = (list, id) => (id === 'none' ? 'no rule' : `"${(list.find((r) => r.id === id) || {}).name || (list.find((r) => r.id === id) || {}).summary || id}"`);

  async function apply() {
    const parts = [];
    if (flat) parts.push(`flat-rate shipping uses ${ruleName(rules.flat, flat)}`);
    if (calc) parts.push(`calculated shipping uses ${ruleName(rules.calculated, calc)}`);
    if (promo) parts.push(`the promotional rule is ${promo === 'on' ? 'on' : 'off'}`);
    if (!parts.length) { notify('Choose a rule (or "No rule") for flat-rate or calculated shipping, or the promotional rule.'); return; }
    if (!target.ids.length) { notify('Choose listings: tick them below, or pick a shipping policy.'); return; }
    const ok = await askConfirm(`${demoNote}On ${target.label}: ${parts.join('; ')}.\n\nCardDesk changes them on eBay ${target.ids.length > 25 ? '25 at a time ' : ''}and reads each one back to check it stuck.`,
      { title: 'Combined shipping', confirmLabel: `Apply to ${plural(target.ids.length, 'listing')}` });
    if (!ok) return;
    setBusy('apply'); setLast(null);
    let ids = target.ids; const changedList = []; const skipped = []; let note = null; let stopped = null; let error = null; let moves = 0;
    const body = (itemIds) => ({ action: 'apply_shipping_rules', itemIds, flatRuleId: flat || undefined, calcRuleId: calc || undefined, promo: promo ? promo === 'on' : undefined });
    try {
      while (ids.length) {
        let r;
        // Applying the same choice twice is harmless, so a timed-out request is simply sent again once.
        try { r = await promoCall(body(ids)); } catch (e) { if (e.status !== 504) throw e; r = await promoCall(body(ids)); }
        changedList.push(...(r.changed_listings || (r.results || []).filter((x) => x.ok)));
        skipped.push(...(r.skipped || (r.results || []).filter((x) => !x.ok)));
        note = r.note || note; stopped = r.stopped || stopped; moves += r.handling_moves?.length || 0;
        if (r.stopped || !r.remaining?.length) break;
        ids = r.remaining;
        setBusy(`apply:${changedList.length}`);
      }
    } catch (e) { error = e.status === 504 ? 'eBay was too slow to answer. Everything changed so far is kept; tap Apply again to carry on.' : e.message; }
    finally { setBusy(null); }
    const changed = changedList.length;
    setLast({ changed, changedList, skipped, note, stopped, error, moves });
    notify(`${demo ? 'Demo: ' : ''}${plural(changed, 'listing')} changed.${skipped.length ? ` ${skipped.length} skipped.` : ''}${error ? ` ${error}` : ''}`);
    if (!demo) load();
  }

  const spin = (k) => (busy && busy.startsWith(k) ? <Loader size={14} className="spin" /> : null);
  const k = f.kind;
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div className="ink-faint" style={{ fontSize: '0.75rem' }}>
        When a buyer gets more than one card, these rules cut the shipping on the extra cards. Rules live on your eBay account; then choose which listings use them.
      </div>
      {err && <div className="accent-red" style={{ fontSize: '0.8rem' }}>Couldn't load shipping rules: {err}</div>}
      {!data && !err && <div className="ink-dim" style={{ fontSize: '0.8rem' }}><Loader size={14} className="spin" /> Loading…</div>}

      {data && <>
        <section style={box} aria-label="Your shipping rules">
          <strong style={{ fontSize: '0.85rem' }}>Your shipping rules</strong>
          {![...rules.flat, ...rules.calculated].length && !rules.promo && <div className="ink-dim" style={{ fontSize: '0.8rem' }}>No rules yet.</div>}
          {[['Flat-rate', rules.flat, 'each_extra_off'], ['Calculated', rules.calculated, 'combine_weight']].map(([title, list, delKind]) => list.map((r) => (
            <div key={r.id} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: '0.8rem' }}>
              <span className="ink-faint" style={{ width: 80 }}>{title}</span>
              <span style={{ flex: '1 1 160px' }}><strong>{r.name || r.summary}</strong>{r.name && r.name !== r.summary ? <span className="ink-dim"> · {r.summary}</span> : null}</span>
              <button className="btn-ghost" aria-label={`Delete ${r.name || r.summary}`} disabled={!!busy} style={{ padding: '4px 8px', fontSize: '0.72rem' }}
                onClick={() => save({ kind: r.kind || delKind, action: 'delete', id: r.id }, 'Delete shipping rule', 'Delete')}><Trash2 size={12} /></button>
            </div>
          )))}
          {rules.promo && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: '0.8rem' }}>
              <span className="ink-faint" style={{ width: 80 }}>Promotional</span>
              <strong style={{ flex: '1 1 160px' }}>{rules.promo.summary}</strong>
              <button className="btn-ghost" aria-label="Delete promotional rule" disabled={!!busy} style={{ padding: '4px 8px', fontSize: '0.72rem' }}
                onClick={() => save({ kind: rules.promo.kind, action: 'delete' }, 'Delete shipping rule', 'Delete')}><Trash2 size={12} /></button>
            </div>
          )}
          {!adding && problem && <div role="alert" className="accent-red" style={{ fontSize: '0.8rem', padding: '8px 10px', border: '1px solid currentColor', borderRadius: 8, overflowWrap: 'anywhere' }}>{problem}</div>}
          <div style={row}>
            <div style={{ ...field, width: 200 }}><label htmlFor="ship-days">Buyers can combine purchases for</label>
              <select id="ship-days" className="bg-input" value={days} onChange={(e) => setDays(e.target.value)}>
                {DAYS.map((d) => <option key={d} value={d}>{d ? `${d} days` : 'No combining'}</option>)}
              </select></div>
            <button className="btn-ghost" disabled={!!busy || String(rules.combine_days ?? 0) === days} style={{ padding: '9px 12px', fontSize: '0.8rem' }}
              onClick={() => save({ combineDays: Number(days) }, 'Combine purchases', 'Save')}>{spin('Combine')} Save</button>
          </div>
          {!adding && <button className="btn-ghost" onClick={() => setAdding(true)} style={{ justifySelf: 'start', padding: '8px 12px', fontSize: '0.8rem', display: 'inline-flex', gap: 6, alignItems: 'center' }}><Plus size={14} /> Add a rule</button>}
          {adding && (
            <div style={{ display: 'grid', gap: 10, borderTop: '1px solid var(--line-soft)', paddingTop: 10 }}>
              <div role="radiogroup" aria-label="Kind of rule" style={{ display: 'grid', gap: 6 }}>
                {KINDS.map(([key, group, label]) => (
                  <label key={key} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: '0.8rem', cursor: 'pointer' }}>
                    <input type="radio" name="ship-kind" value={key} checked={k === key} onChange={set('kind')} style={radio} />
                    <span><span className="ink-faint">{group}:</span> {label}</span>
                  </label>
                ))}
              </div>
              <div style={row}>
                {(k === 'each_extra_ships_for' || k === 'each_extra_off') && <div style={{ ...field, width: 140 }}><label htmlFor="ship-amount">{k === 'each_extra_off' ? '$ off each extra' : 'Each extra card $'}</label>
                  <input id="ship-amount" className="bg-input" type="number" min="0" step="0.01" value={f.amount} onChange={set('amount')} /></div>}
                {k === 'each_extra_pct_off' && <div style={{ ...field, width: 120 }}><label htmlFor="ship-pct">% off</label>
                  <input id="ship-pct" className="bg-input" type="number" min="1" max="100" value={f.pct} onChange={set('pct')} /></div>}
                {k === 'weight_off' && <div style={{ ...field, width: 120 }}><label htmlFor="ship-oz">Ounces off</label>
                  <input id="ship-oz" className="bg-input" type="number" min="1" max="160" value={f.ounces} onChange={set('ounces')} /></div>}
                {k.startsWith('promo_') && <div style={{ ...field, width: 140 }}><label htmlFor="ship-cost">{k === 'promo_cap' ? 'Most per order $' : 'Shipping $ (0 = free)'}</label>
                  <input id="ship-cost" className="bg-input" type="number" min="0" step="0.01" value={f.cost} onChange={set('cost')} /></div>}
                {k === 'promo_spend' && <div style={{ ...field, width: 140 }}><label htmlFor="ship-spend">When they spend $</label>
                  <input id="ship-spend" className="bg-input" type="number" min="1" step="0.01" value={f.orderAmount} onChange={set('orderAmount')} /></div>}
                {k === 'promo_items' && <div style={{ ...field, width: 140 }}><label htmlFor="ship-count">When they buy (cards)</label>
                  <input id="ship-count" className="bg-input" type="number" min="2" max="100" value={f.itemCount} onChange={set('itemCount')} /></div>}
                {!k.startsWith('promo_') && <div style={{ ...field, flex: '1 1 160px' }}><label htmlFor="ship-name">Name (optional)</label>
                  <input id="ship-name" className="bg-input" maxLength={50} value={f.name} onChange={set('name')} /></div>}
              </div>
              {k.startsWith('promo_') && rules.promo && <div className="ink-faint" style={{ fontSize: '0.72rem' }}>eBay allows one promotional rule; this replaces "{rules.promo.summary}".</div>}
              {problem && <div role="alert" className="accent-red" style={{ fontSize: '0.8rem', padding: '8px 10px', border: '1px solid currentColor', borderRadius: 8, overflowWrap: 'anywhere' }}>{problem}</div>}
              <div style={row}>
                <button className="btn-primary" disabled={!!busy} onClick={addRule} style={{ padding: '10px 14px', display: 'inline-flex', gap: 6, alignItems: 'center' }}>{spin('New') || spin('Replace')} Save rule</button>
                <button className="btn-ghost" disabled={!!busy} onClick={() => { setAdding(false); setProblem(null); }} style={{ padding: '10px 14px', fontSize: '0.8rem' }}>Cancel</button>
              </div>
            </div>
          )}
        </section>

        <section style={box} aria-label="Which listings use them">
          <strong style={{ fontSize: '0.85rem' }}>Which listings use them</strong>
          <div style={{ display: 'grid', gap: 6 }} role="radiogroup" aria-label="Listings">
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: '0.8rem' }}>
              <input type="radio" name="ship-who" checked={who === 'picked'} onChange={() => setWho('picked')} style={radio} /> Ticked listings ({picked.length})
            </label>
            {groups.map((g) => (
              <label key={g.key} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: '0.8rem' }}>
                <input type="radio" name="ship-who" checked={who === g.key} onChange={() => setWho(g.key)} style={radio} />
                <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{g.name} <span className="ink-dim">· {plural(g.count, 'listing')}{g.shipping ? ` · ${g.shipping === 'flat' ? 'flat-rate' : 'calculated'}` : ''}{g.min_price != null ? ` · ${usd(g.min_price)}–${usd(g.max_price)}` : ''}</span>
                  {g.checked > 0 && <><br /><span className="ink-faint">Confirmed on eBay: promotional rule on {g.promo_on} of {g.count}{g.rule_on ? ` · a shipping rule on ${g.rule_on}` : ''}</span></>}</span>
              </label>
            ))}
          </div>
          <div style={row}>
            <div style={{ ...field, width: 220 }}><label htmlFor="ship-flat">Flat-rate listings</label>
              <select id="ship-flat" className="bg-input" value={flat} onChange={(e) => setFlat(e.target.value)}>
                <option value="">Don't change</option><option value="none">No rule</option>
                {rules.flat.map((r) => <option key={r.id} value={r.id}>{r.name || r.summary}</option>)}
              </select></div>
            <div style={{ ...field, width: 220 }}><label htmlFor="ship-calc">Calculated-shipping listings</label>
              <select id="ship-calc" className="bg-input" value={calc} onChange={(e) => setCalc(e.target.value)}>
                <option value="">Don't change</option><option value="none">No rule</option>
                {rules.calculated.map((r) => <option key={r.id} value={r.id}>{r.name || r.summary}</option>)}
              </select></div>
            <div style={{ ...field, width: 160 }}><label htmlFor="ship-promo">Promotional rule</label>
              <select id="ship-promo" className="bg-input" value={promo} onChange={(e) => setPromo(e.target.value)}>
                <option value="">Don't change</option>{rules.promo && <option value="on">On</option>}<option value="off">Off</option>
              </select></div>
          </div>
          <button className="btn-primary" disabled={!!busy} onClick={apply} style={{ justifySelf: 'start', padding: '10px 14px', display: 'inline-flex', gap: 6, alignItems: 'center' }}>
            {spin('apply') || <Truck size={14} />} {busy?.startsWith('apply:') ? `${busy.slice(6)} done…` : `Apply to ${target.short}`}
          </button>
          {last && (
            <div role={last.stopped === 'alarm' || last.error ? 'alert' : 'status'} style={{ fontSize: '0.8rem', display: 'grid', gap: 6, overflowWrap: 'anywhere' }}>
              <span><strong>{plural(last.changed, 'listing')} changed</strong>{last.skipped.length ? `, ${last.skipped.length} skipped` : ''}.</span>
              {last.error && <span className="accent-red">Stopped: {last.error}</span>}
              {last.note && <span className={last.stopped === 'alarm' ? 'accent-red' : 'ink-dim'}>{last.note}</span>}
              {last.moves > 0 && <span className="ink-dim">eBay moved {plural(last.moves, 'listing')} to the same shipping with a different handling time (for example 3 business days to 1). That's eBay matching the handling time, not a shipping change, and the rule was applied.</span>}
              {last.skipped.length > 0 && (
                <details open={last.skipped.length <= 10}>
                  <summary style={{ cursor: 'pointer' }}>Skipped ({last.skipped.length})</summary>
                  <ul aria-label="Skipped listings" style={{ margin: '6px 0 0', paddingLeft: 18, display: 'grid', gap: 4 }}>
                    {last.skipped.map((x) => (
                      <li key={x.item_id}><a href={`https://www.ebay.com/itm/${x.item_id}`} target="_blank" rel="noreferrer">{x.item_id}</a>{x.title ? ` · ${x.title}` : ''}<br /><span className="ink-dim">{x.error}</span></li>
                    ))}
                  </ul>
                </details>
              )}
              {last.changed > 0 && (
                <details>
                  <summary style={{ cursor: 'pointer' }}>Changed ({last.changed})</summary>
                  <ul aria-label="Changed listings" style={{ margin: '6px 0 0', paddingLeft: 18, display: 'grid', gap: 2 }}>
                    {last.changedList.map((x) => <li key={x.item_id}>{x.item_id}{x.title ? ` · ${x.title}` : ''}</li>)}
                  </ul>
                </details>
              )}
            </div>
          )}
        </section>
      </>}
    </div>
  );
}
