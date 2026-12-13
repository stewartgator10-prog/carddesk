-- Offers sent to a listing's interested buyers (watchers and cart adds) through eBay's Negotiation API,
-- from the Repricer or the AI connector. Kept so the seller sees what was sent, isn't sending the same
-- listing offers over and over, and can see which sales followed an offer. Additive only.
create table if not exists public.ebay_watcher_offers (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users(id) on delete cascade,
  item_id       text not null,
  title         text,
  list_price    numeric,
  offer_price   numeric,
  discount_pct  numeric,
  buyers        integer not null default 0,
  offer_ids     text[] not null default '{}',
  message       text,
  sent_at       timestamptz not null default now(),
  expires_at    timestamptz not null
);
create index if not exists ebay_watcher_offers_user_idx on public.ebay_watcher_offers (user_id, sent_at desc);
create index if not exists ebay_watcher_offers_item_idx on public.ebay_watcher_offers (user_id, item_id);

alter table public.ebay_watcher_offers enable row level security;
drop policy if exists "owner can read own watcher offers" on public.ebay_watcher_offers;
create policy "owner can read own watcher offers" on public.ebay_watcher_offers
  for select using (user_id = (select auth.uid()));
