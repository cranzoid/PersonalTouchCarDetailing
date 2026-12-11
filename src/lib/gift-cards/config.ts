import type { BusinessSettings } from "@/lib/settings";

/**
 * Gift card settings, kept on their own key (`giftCards`) in business_settings
 * and edited on Admin → Gift cards. Owner's answers of 2026-12-11: presets of
 * $50/$100/$150/$250, any amount from $25 to $1,000, at most $1,000 an order.
 */
export type GiftCardSettings = {
  /** Gift cards can be bought on the website. The kill switch. */
  salesOpen: boolean;
  presetCents: number[];
  minCents: number;
  maxCents: number;
  /**
   * Most one email address may buy in 24 hours, across orders. Gift cards are
   * the classic thing to buy with a stolen card, so a burst from one buyer is
   * held to this.
   */
  dailyLimitCents: number;
  /** Stamped on each card, so later wording changes never rewrite what was agreed. */
  termsVersion: string;
};

export const GIFT_CARD_SETTINGS_DEFAULTS: GiftCardSettings = {
  salesOpen: true,
  presetCents: [5000, 10000, 15000, 25000],
  minCents: 2500,
  maxCents: 100000,
  dailyLimitCents: 200000,
  termsVersion: "2026-12.1",
};

export function giftCardSettings(settings: Pick<BusinessSettings, "giftCards">): GiftCardSettings {
  const stored: Partial<GiftCardSettings> = settings.giftCards ?? {};
  const merged = { ...GIFT_CARD_SETTINGS_DEFAULTS, ...stored };
  const presets = Array.isArray(merged.presetCents)
    ? merged.presetCents.filter((c) => Number.isInteger(c) && c >= merged.minCents && c <= merged.maxCents)
    : GIFT_CARD_SETTINGS_DEFAULTS.presetCents;
  return { ...merged, presetCents: presets.length ? presets : GIFT_CARD_SETTINGS_DEFAULTS.presetCents };
}

/**
 * The customer-facing terms. Plain statements only: no expiry and no fees are
 * Ontario law (Consumer Protection Act, O. Reg. 17/05) for a card sold for a
 * dollar value. Deliberately silent on tax — the owners asked that a $100 card
 * be described as a $100 card and nothing more.
 */
export function giftCardTerms(phone: string): string[] {
  return [
    "Never expires, and there are no fees.",
    "Use it toward any service, in one visit or over several. The balance carries over.",
    "Can't be used for monthly membership payments.",
    "Not refundable and not exchangeable for cash.",
    `Treat it like cash: keep the code private. Lost the email? Call ${phone} and we'll resend it.`,
  ];
}
