/**
 * The donation window + the pool's total for /donate, read ONCE per page request. React's `cache()` remembers the
 * answer for the duration of one server render (not between visitors), so the giving form and the teaser show the
 * SAME numbers and the database is asked once, not twice. Server-only.
 */
import { cache } from "react";
import { donationWindow, poolDonationTotal } from "@repo/payments/community";

export const getDonatePool = cache(async () => {
  const win = await donationWindow();
  // "Raised" = the pool being collected now (in December: next Christmas's, not the one already shared out).
  return { win, total: await poolDonationTotal(win.poolYear) };
});
