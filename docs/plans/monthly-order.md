# Monthly order list (owner 2026-12-26)
"we should shop at the close of every month so we dont have a huge order in november ... cron job to email or update admin of
products that are fully funded and should be ordered"

- **When:** the daily money job, after it secured the funded gifts. On the 1st (early morning, Central) for the month that
  just closed; if that run fails, it tries again each day up to the 7th. **Plus one final list** when the December pay-up ends (Dec 4 by
  default): gifts finished on Dec 1–3 can't wait for January 1, we ship by Dec 10. The final one waits until the Dec 1 share-out landed.
- **What:** every Elf Shop gift that is locked (Christmas Magic spent) and not bought yet, whatever month it was funded in, grouped
  by store and product with quantities and the amount funded. Nothing to order = no email. Never a child or family name.
- **Who:** every active admin, in their language. Button → admin Fulfilment, where the same grouped list is always up to date.
- Prices of these gifts are read again every week; toys we could not check are marked "Check price" / ⚠ (docs/plans/shop-pages.md).
- Partner stores are not in it: they get their own daily order email.
- `LOCKED_NOT_BOUGHT_ALERT_DAYS` 14 → 35: with monthly shopping, "late" means a monthly order was missed.
- One mark (PlatformSettings.orderReminder.period) = sent. No new collection, index, cron entry or env name.
