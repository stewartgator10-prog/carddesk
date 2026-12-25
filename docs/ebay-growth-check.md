# eBay call limits and the Application Growth Check

Status: draft, not submitted. The eBay developer account holder submits it at developer.ebay.com
(My Account → Application Growth Check), for the CardDesk production keyset.

## Step 1: read the current limits (no change to anything)
Once this branch is live, either of these shows eBay's own limits per call name, what's used today
and when it resets:
- `GET /api/ebay-quota` while signed in (add `?listings=13&prices=30&buy2=13` to describe the day), or
- the AI connector tool `ebay_call_limits`.

`limits.app` is the whole CardDesk app (every seller), `limits.user` is calls made for this seller.
Error 518 is the Trading API saying a call name's limit for the window is used up. The check
(`VerifyAddFixedPriceItem`) and publishing (`AddFixedPriceItem`) are separate call names with separate
counts, which is why a check could pass on Dec 15 while publishing failed.

## Step 2: size the request
Calls CardDesk makes per operation (from the code):

| Operation | eBay calls |
|---|---|
| Check one card | 1 VerifyAddFixedPriceItem (photos go through the Media API, a separate limit) |
| Publish one card | 1 AddFixedPriceItem (+1 Marketing API call for Promoted Listings) |
| Sync listings | 1 GetMyeBaySelling per 200 listings (3 for ~550 listings) |
| Combined shipping (Buy-2) on one listing | 2 GetItem + 1 ReviseFixedPriceItem (+1 GetItem now and then), plus 1 GetShippingDiscountProfiles per 25 listings |
| Price change | 1 ReviseInventoryStatus per 4 listings; Best Offer retry +1 GetItem +1 ReviseFixedPriceItem |
| Price change across $20 (shipping tier) | +1 ReviseFixedPriceItem +1 GetItem |

A normal day (13 new listings, 6 syncs, Buy-2 on the 13 new ones, 30 price changes) is about 115
Trading calls: 20 checks, 13 publishes, 18 syncs, 36 GetItem, 19 ReviseFixedPriceItem, 8 price calls.
A rollout across every listing is far bigger: Buy-2 on 445 listings is about 1,300 to 1,800 GetItem and
ReviseFixedPriceItem calls, and each repeated pass adds the same again. The Dec 15 to 22 evening passes
were days like that.

Suggested request: enough for 40 new listings a day plus a full-account combined-shipping or repricing
pass, with room to spare. As a starting figure, 5,000 calls a day for each of GetItem and
ReviseFixedPriceItem and 500 a day for each of VerifyAddFixedPriceItem and AddFixedPriceItem. Adjust
after Step 1 shows the current numbers.

## What Jackson supplies
- Seller account and authorization for CardDesk to act on it (already granted by the eBay connection).
- Usage: the 13-a-day drip, checks, syncs, evening Buy-2 attaches, repricing volume.

## Done
eBay confirms the raised limits. A clean day with no 518 is good evidence, not proof.
