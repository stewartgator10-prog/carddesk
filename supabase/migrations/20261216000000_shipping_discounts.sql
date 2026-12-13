-- Combined shipping: which eBay shipping-discount rule each live listing uses, as last checked by
-- CardDesk after applying a rule (eBay holds the rules themselves). Additive only.
alter table public.ebay_listings
  add column if not exists ship_discount_id text,
  add column if not exists ship_promo boolean,
  add column if not exists ship_checked_at timestamptz;
