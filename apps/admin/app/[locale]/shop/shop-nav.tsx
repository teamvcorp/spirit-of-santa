/**
 * The Elf Shop's pages as pills (S6): the shop itself, "Most wished" and "Toys to check". Server component; uses the shared
 * SectionNav with the admin app's locale-aware Link.
 */
import { getTranslations } from "next-intl/server";
import { SectionNav } from "@repo/ui/section-nav";
import { Link } from "@/i18n/navigation";

export async function ShopNav({ current }: { current: "shop" | "most-wished" | "to-check" }) {
  const t = await getTranslations("Shop");
  const items = [
    { key: "shop", href: "/shop", label: t("navShop"), current: current === "shop" },
    { key: "most-wished", href: "/shop/most-wished", label: t("navMostWished"), current: current === "most-wished" },
    { key: "to-check", href: "/shop/to-check", label: t("navToCheck"), current: current === "to-check" },
  ];
  return <SectionNav label={t("navLabel")} items={items} LinkComponent={Link} className="mb-6" />;
}
