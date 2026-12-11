import Link from "next/link";
import { requirePageStaff } from "@/lib/auth/page";
import { giftCardSettings } from "@/lib/gift-cards/config";
import { getSettings } from "@/lib/settings";
import { GiftCardSettingsForm } from "./settings-form";

export const dynamic = "force-dynamic";

export default async function GiftCardSettingsPage() {
  await requirePageStaff("manage_gift_cards");
  const config = giftCardSettings(await getSettings());
  return (
    <div className="max-w-3xl">
      <Link href="/admin/gift-cards" className="text-sm text-accent-300 hover:underline">← Gift cards</Link>
      <h1 className="mt-4 text-2xl font-bold text-white">Gift card settings</h1>
      <p className="mt-1 text-sm text-ink-400">
        What the website offers. Changes apply to new purchases; cards already sold keep their value.
      </p>
      <GiftCardSettingsForm
        initial={{
          salesOpen: config.salesOpen,
          presetDollars: config.presetCents.map((c) => c / 100),
          minDollars: config.minCents / 100,
          maxDollars: config.maxCents / 100,
          dailyLimitDollars: config.dailyLimitCents / 100,
        }}
      />
    </div>
  );
}
