/**
 * THE ONE LIST of illustration files (Phase 8.5; Firefly set 2026-12-05, docs/design/firefly-prompts.md "File names").
 * Files live in apps/family/public/illustrations. To swap a picture: replace the file and keep its name (and update
 * width/height here if its shape changed). Nothing else in the code names these files.
 *
 * width/height = the file's REAL pixel size (the files are already cropped to their final shapes; pages never crop
 * them again, they only scale). Used by next/image (layout space reserved, no jumping) and the email header.
 */
export type Picture = { readonly src: string; readonly width: number; readonly height: number };

/** Small fixed pieces (older, unchanged). */
export const ILLUSTRATIONS = {
  giftBox: "/illustrations/gift-box.svg",
  /** "Find the elf" game (2026-11-16, components/hidden-elf.tsx): owner-supplied picture, trimmed to 250x360 WebP. */
  elf: "/illustrations/elf.webp",
} as const;

const pic = (file: string, width: number, height: number): Picture => ({ src: `/illustrations/${file}`, width, height });

/** The Firefly pictures (owner 2026-12-05) and where each one shows. */
export const PICTURES = {
  /** Home hero, Winter Magic theme (16:9). */
  heroWinter: pic("hero-winter.webp", 1152, 648),
  /** Home hero, Festive theme (16:9). */
  heroFestive: pic("hero-festive.webp", 1344, 756),
  /** Home "How the magic works" steps 1 to 3 (square). */
  step1: pic("step-1-good-deed.webp", 768, 768),
  step2: pic("step-2-earn-magic.webp", 768, 768),
  step3: pic("step-3-wishes.webp", 768, 768),
  /** Home "How the magic works" heading (there is no separate How-it-works page: the header links to #how). */
  santa: pic("santa.webp", 768, 768),
  /** Home "For families" card. */
  forFamilies: pic("for-families.webp", 1152, 768),
  /** Home "For Secret Santas" card and the top of /donate. */
  secretSanta: pic("secret-santa.webp", 1152, 768),
  /** Top of "Our stores" (/partners). */
  ourStores: pic("our-stores.webp", 1152, 768),
  /** Kid wish list with no gifts yet. */
  emptyWishList: pic("empty-wish-list.webp", 768, 768),
  /** Celebration when a gift is fully funded (owner chose the "alt" picture). */
  giftFunded: pic("gift-funded.webp", 1024, 1024),
  /** Closed page, Dec 26 to 31 (and Jan 1 while resetting). */
  seasonClosed: pic("season-closed.webp", 1152, 768),
  /** Link preview (og:image). JPG copy of social-share.webp: some sites (Facebook, LinkedIn) don't take WebP. */
  socialShare: pic("social-share.jpg", 1200, 630),
  /** Top of every email. PNG: many mail apps don't show WebP. */
  emailHeader: pic("email-header-strip.png", 1344, 336),
  /** FAMILY site header logo (owner 2026-12-05): round Santa-face crop of santa.webp (224x224 = 4x the 56px header). */
  santaLogo: pic("santa-logo.webp", 224, 224),
} as const satisfies Record<string, Picture>;
