# Roadmap

What card sellers need, and where Tyche Cards stands. The product lead keeps the Status column current.
Status: **Live** (on both sites) · **Founder** (on jaxspic, not promoted) · **Specced** · **Next** · **Later** · **Idea**.
Plan: the lowest plan that includes it on Tyche Cards.

## Listing
| Feature | Plan | Status | Notes |
|---|---|---|---|
| Snap to list: AI identifies, prices, titles, describes | Free | Live | Haiku first, Opus for hard cards |
| Japanese Pokémon priced from TCGplayer's Japanese market (set code + number) | Free | Live | TCGCSV category 85; eBay listings when no match |
| Photo cleanup: straighten and crop (corners kept); AI and by hand | Free | Live | |
| Multiple photos per listing (up to 24) | Free | Live | |
| Publish to eBay with the seller's own policies | Free | Live | |
| Edit live eBay listings (photos, title, description) | Basic | Live | |
| Import listings made before Tyche Cards | Elite | Live | |
| **List on Whatnot** (Buy It Now in shop; shows and auctions later) | Pro | Specced | docs/specs/cross-listing-whatnot.md |
| List on Shopify and TCGplayer | Pro | Next | adapters on the marketplace layer in docs/specs/cross-listing-whatnot.md |
| List on more marketplaces (Mercari, CollX) | Pro | Later | one adapter per marketplace |
| One stock count across marketplaces (sell once, delist everywhere) | Pro | Specced | docs/specs/cross-listing-whatnot.md |
| Marketplace tokens encrypted at rest (Whatnot now, eBay next) | Free | Specced | docs/specs/cross-listing-whatnot.md, open question 1 |
| Bulk scanner support (feeder scanners, front and back pairs) | Basic | Later | |
| Sports cards | Free | Later | different eBay category and specifics |
| Graded slab details (cert lookup, label read) | Basic | Idea | |
| Lots and bulk listings (e.g. 100 commons) | Basic | Idea | |

## Pricing
| Feature | Plan | Status | Notes |
|---|---|---|---|
| Catalog prices (TCGplayer via TCGdex/Scryfall/TCGCSV/Lorcast/OPTCG) and eBay median | Free | Live | |
| Repricer with market and competing listings | Pro | Live | |
| Best Offer on/off, 90% auto-accept/decline; 2% promotion on new listings | Pro | Live | |
| Promotions on live listings: Promoted Listings at a chosen ad rate, and sales (5–80% off, 1–45 days), for picked cards or all; Repricer and the AI connector | Pro | Live | Sales need an eBay Store |
| Offers to watchers (eBay's offers to interested buyers, % off or a set price, 2 days) and promotion results (sales by discount, watcher offer, Promoted Listings or none, plus eBay's per-discount report); Repricer and the AI connector | Pro | Live | |
| Promotion builder: order discounts, buy X get Y, volume pricing, coupons (public or private code), sales; all listings / chosen / category + price range, leave out up to 100; start and end dates; every promotion on the account with pause, resume, end; Repricer and the AI connector | Pro | Live | Most types need an eBay Store. |
| Combined shipping: eBay shipping-discount rules (each extra card ships free / $X / $X off / % off; calculated shipping weighed as one package or oz off; one promotional rule: free or $X over a spend, for N+ cards, or a cap per order), days to combine purchases, and which listings use them (ticked or by shipping policy, 25 at a time, read back from eBay); Repricer and the AI connector | Pro | Live | eBay may keep a shipping policy's own setting: then the seller ticks "Apply shipping discount" in that policy in Seller Hub (the screen says so). |
| Scheduled markdowns (e.g. -5% every 14 days unsold) | Pro | Idea | |
| Price history charts per card | Pro | Idea | |

## Buying and collection
| Feature | Plan | Status | Notes |
|---|---|---|---|
| Buy offers from a binder-page photo | Elite | Live | |
| Collection tracking with nightly value and sell alerts | Pro | Live | |
| Want list alerts (tell me when a card I want shows up cheap) | Pro | Idea | |

## Money
| Feature | Plan | Status | Notes |
|---|---|---|---|
| Costs per card, purchase splits, eBay sales matched to stock, real P&L | Pro | Live | |
| Sales tax and accounting export (QuickBooks/Xero CSV) | Pro | Later | |

## Assistant and workflow
| Feature | Plan | Status | Notes |
|---|---|---|---|
| AI app connector (Claude, Muse) with access keys | Elite | Live | |
| Update notice when a new version is out | Free | Live | |

## Stores (future Store plan)
| Feature | Status | Notes |
|---|---|---|
| Business accounts with staff roles | Idea | |
| Counter trade-in with store credit | Idea | builds on buy offers |
| POS connection (Square, Shopify POS) and price labels | Idea | |
| Consignment tracking | Idea | |

## Product site
| Feature | Status | Notes |
|---|---|---|
| Homepage, pricing, terms, privacy | Live | needs Netlify link + keys to go public |
| Branded sign-in emails via Resend | Live | paste templates into Supabase |
| Comparison pages ("Tyche Cards vs …") | Idea | marketing |
