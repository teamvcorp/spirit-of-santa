/**
 * One Firefly picture from THE ONE LIST (@repo/lib/illustrations via @/lib/illustrations). Shared rules (owner
 * 2026-12-05): next/image with the file's real width/height (space reserved, no layout jump) and a `sizes` hint
 * (the right download size per screen); lazy-loaded unless `eager` (the hero only); never cropped again (the files
 * already have their final shape, so the box keeps the picture's own aspect ratio).
 * Decorative by default (alt=""): the text next to each picture already says what it shows.
 */
import Image from "next/image";
import type { Picture } from "@/lib/illustrations";

export function Illustration({
  picture,
  sizes,
  className = "",
  alt = "",
  eager = false,
}: {
  picture: Picture;
  /** e.g. "(min-width: 1120px) 360px, 100vw": how wide it shows, so phones download a small version. */
  sizes: string;
  className?: string;
  alt?: string;
  eager?: boolean;
}) {
  return (
    <Image
      src={picture.src}
      width={picture.width}
      height={picture.height}
      sizes={sizes}
      alt={alt}
      loading={eager ? "eager" : "lazy"}
      className={`h-auto w-full ${className}`}
    />
  );
}
