# Illustrations (family app): files in `apps/family/public/illustrations/`

These are **placeholders** (Phase 8.5, "Winter Night"). To use a custom graphic, **replace the file and
keep its name**: the app picks it up with no code change. Prefer SVG; a PNG/WebP works too if you
also update the path in `apps/family/lib/illustrations.ts` (the ONE list of illustration paths).

| File | Where it shows | Shape |
| --- | --- | --- |
| `gift-box.svg` | "Fully funded!" celebration; the wrapped-gift picture of a SURPRISE gift on the child's wish list (2026-11-08) | square |
| `elf.webp` | "Find the elf" game (2026-11-16): peeks in from the edge of 10 kid/public pages (`components/hidden-elf.tsx`). Owner-supplied picture (original kept by the owner, not in git), trimmed to 250×360 WebP with `sharp`; to replace it, keep a TRANSPARENT background and a tall shape. | tall, transparent |

**The home page hero (cottage, moon, snow) is not a file** since the Winter Magic / Festive themes (2026-11-08). It's
drawn in code, `apps/family/components/hero-scene.tsx`, so the theme switch can recolour it instantly through CSS
variables (`apps/family/app/themes.css`). Swapping it for an artist's version means replacing that component, keeping
it word-free, `aria-hidden`, and its animations off for reduced motion.

Rules for replacements:

- No photos of real children (privacy).
- Keep important content away from the bottom ~20% (the page content overlaps it a little on phones).
- Animations inside an SVG are fine; wrap them in `@media (prefers-reduced-motion: reduce) { … animation: none }`
  like the placeholders do (people who ask their device for less motion must not see them).
- Text inside images can't be translated: keep images word-free.

## Firefly pictures (2026-12-05)
All file names + real sizes live in ONE list: packages/lib/src/illustrations.ts (PICTURES; re-exported by apps/family/lib/illustrations.ts; the email header reads it too). Swap a picture: replace the file in apps/family/public/illustrations, keep the name (update width/height there if the shape changed). Shown with components/illustration.tsx (next/image, lazy except the hero, decorative alt). Hero: one picture per theme, swapped by CSS (magic.css .sos-hero-*), headline stays on the band above it, no picture below 640px. Link preview: social-share.jpg (JPG copy of the webp). Email header: email-header-strip.png from the family site (FAMILY_APP_URL, else www).
