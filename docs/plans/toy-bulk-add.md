# Add ready toys together (owner 2026-12-26)

**Why.** Adding 476 toys one by one takes days. Owner: "can we automate this" → yes; then "stop checking recalled toys, we
can edit later, just need to get the store up and working".

**How it works.** Admin → Elf Shop → Toys to check → "Add N ready toys to the shop". Up to 50 ticked toys per page; untick
what you don't want, tick the one confirmation, "Add these to the shop". Then the next 50 appear.

**Ready =** still to check, has the store's own link and a price, sold by the store itself, not "store only / backorder /
out of stock" in the list, and no word a grown-up should judge (`TOY_WORDS_TO_LOOK_AT`: blasters, magnet balls, water
beads…). In the real list: 457 of 476. The others keep the one-by-one form.

**Rules**
- The browser sends only ids. Name, price and "is it ready?" are read again from our own rows (never trust client prices).
- Every toy goes through publishToy → addToShop: same schema, price buffer, unique product, own transaction, audit row.
- Pictures: one tick for the group, never pre-ticked (needs the stores' permission).
- **No recall check** for toys from this list (group or single). The audit row says `recallCheckedOn: null`, so these toys
  can be found and checked later. The normal "Add to shop" form and Snap a Gift still ask for one.
- Prices are the list's. The existing soft-price check re-reads the price before a gift is fully funded.

**Tried and set aside:** a paid check of each store page (~6 cents a toy; only Target, Kohl's, LEGO, FAO Schwarz and Disney
Store can be read, 226 toys) and matching against the government's list (free, no key:
`https://www.saferproducts.gov/RestWebServices/Recall?format=json&RecallDateStart=YYYY-MM-DD`, about 2,100 recalls since
2021; word matching flagged 38 toys, many of them false alarms). A good base if we want the check back.

**Test:** scripts/e2e/browser-toy-list.ts.
