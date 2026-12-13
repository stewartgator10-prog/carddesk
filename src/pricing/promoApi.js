// Browser client for /api/ebay-promotions (promotions, sales, offers to watchers, results).
import { apiFetch } from '../lib/supabase.js';

export async function promoCall(body, view, params = {}) {
  const qs = view ? `?${new URLSearchParams({ view, ...params })}` : '';
  const res = await apiFetch(`/api/ebay-promotions${qs}`, {
    method: body ? 'POST' : 'GET',
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok || data.error) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}
