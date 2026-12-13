-- Promotions on live eBay listings: Promoted Listings (ad rate) and sale prices (markdown sales),
-- turned on and off from the Repricer and the AI connector. Additive only.

-- Promoted Listings: the ad rate (%) of the listing's ad in the seller's CardDesk campaign, or null when
-- CardDesk knows it isn't promoted there (ads made in Seller Hub, in other campaigns, aren't tracked).
alter table public.ebay_listings add column if not exists promo_rate numeric(5,1);
alter table public.ebay_listings add column if not exists promo_at timestamptz;

-- The sale (markdown) a listing is in, as started from CardDesk.
alter table public.ebay_listings add column if not exists sale_id text;
alter table public.ebay_listings add column if not exists sale_pct integer;
alter table public.ebay_listings add column if not exists sale_ends_at timestamptz;

-- Sales started from CardDesk. promotion_id is eBay's id (without the "@EBAY_US" suffix).
-- body is what was sent to eBay: changing a sale on eBay means sending the whole thing again.
create table if not exists public.ebay_sales (
  user_id       uuid not null references auth.users(id) on delete cascade,
  promotion_id  text not null,
  name          text,
  pct           integer not null,
  item_ids      text[] not null default '{}',
  starts_at     timestamptz not null,
  ends_at       timestamptz not null,
  body          jsonb,
  ended_early_at timestamptz,
  created_at    timestamptz not null default now(),
  primary key (user_id, promotion_id)
);

alter table public.ebay_sales enable row level security;
drop policy if exists "owner can read own sales" on public.ebay_sales;
create policy "owner can read own sales" on public.ebay_sales
  for select using (user_id = (select auth.uid()));
