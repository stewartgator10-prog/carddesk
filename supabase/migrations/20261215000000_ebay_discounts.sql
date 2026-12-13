-- Promotions made with CardDesk's promotion builder (order discounts, buy X get Y, volume pricing,
-- coupons, sales). eBay holds the promotion itself; this keeps what was sent and a plain summary so the
-- list can say what each one does. Additive only.
create table if not exists public.ebay_discounts (
  user_id       uuid not null references auth.users(id) on delete cascade,
  promotion_id  text not null,
  type          text not null,
  name          text,
  summary       text,
  starts_at     timestamptz,
  ends_at       timestamptz,
  body          jsonb,
  created_at    timestamptz not null default now(),
  primary key (user_id, promotion_id)
);
alter table public.ebay_discounts enable row level security;
drop policy if exists "owner can read own discounts" on public.ebay_discounts;
create policy "owner can read own discounts" on public.ebay_discounts
  for select using (user_id = (select auth.uid()));
