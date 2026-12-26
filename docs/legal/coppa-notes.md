# COPPA notes (children's privacy, United States)

Checked 2026-12-26 for [the extension plan](../plans/browser-extension.md). Not legal advice: a list of facts and
questions for the lawyer. Rule text read at Cornell LII (16 CFR Part 312, as amended 90 FR 16977, Apr. 22, 2025); the
official eCFR and Federal Register pages blocked automated reading, so confirm wording there.

## What the current rule says
- **In force:** the FTC says the 2025 amendments "fully went into effect on April 22, 2026".
  https://www.ftc.gov/news-events/news/press-releases/2026/12/ftc-warns-four-companies-about-compliance-childrens-privacy-law
- **Recent enforcement (same page, Dec 22, 2026):** letters to four operators about persistent identifiers and a missing
  written data retention policy in the online notice. Civil penalties up to $53,088 per violation.
- **Personal information (312.2)** includes persistent identifiers such as an IP address or device id, and information
  about a child combined with an identifier.
- **Consent (312.5):** before collecting, and again for a material change. Card transactions that notify the account
  holder of each transaction are a listed method.
- **Third parties (312.5(a)(2)):** parents must be able to agree to collection without agreeing to disclosure, unless
  disclosure is integral to the service; otherwise separate consent.
- **Only what is needed (312.7).**
- **Security (312.8):** a written program, a named person, yearly risk review, written assurances from providers.
- **Retention (312.10):** never indefinite; a written policy with purposes and deletion times, shown in the notice.
- **Nonprofits:** some are outside the rule (312.2, "operator"); the FTC still encourages the same protection, and one
  that works for the profit of commercial members may be covered (FAQ A.5). Treat us as covered.
  https://www.ftc.gov/business-guidance/resources/complying-coppa-frequently-asked-questions

## What the extension would collect
Child profile chosen, product link, title, price, picture address, barcode, time, which linked browser. The IP address is
used for rate limits. No history, no page content beyond those fields, no advertising or analytics.

## Needs legal review before launch
1. Is the extension a material change? We plan a new notice and a separate per-child opt-in behind the PIN.
2. Is an existing parent's $5 card registration plus that PIN opt-in enough, or is a new verifiable consent needed? What
   about children registered by promo after the first child paid?
3. Notice wording (English + Spanish) for the site, the extension and both store listings.
4. Device id and IP address: is security / internal operations the right basis, and is our notice wording enough?
5. Third parties: hosting, database, email, and the AI store search (product words only). Integral, or separate consent?
   Do we hold written assurances from each?
6. Retention: waiting 14 days, closed 30 days, linked browser 90 days without use. Is our written policy complete?
7. Do we have the written security program and named person (312.8)?
8. Does The Von Der Becke Academy Corp or another entity operate the service, and is it covered?
9. State children's privacy and app-store age laws (not researched here).
10. Store rules on data use, and how the listing should describe use by children.

Housekeeping: [lawyer-packet.md](lawyer-packet.md) lists the privacy and consent versions as `2026-12-05b`, but the code
says `2026-12-21`. Update the packet before sending it.
