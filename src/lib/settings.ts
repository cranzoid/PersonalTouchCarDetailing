import { db, schema } from "@/db";
import type { WashOffer } from "@/lib/wash-offer";
import { MEMBERSHIP_SETTINGS_DEFAULTS, type MembershipSettings } from "@/lib/memberships/config";
import { GIFT_CARD_SETTINGS_DEFAULTS, type GiftCardSettings } from "@/lib/gift-cards/config";

/**
 * Typed business settings over the key/value businessSettings table.
 * Identity defaults below are owner-confirmed (2026-07-19); everything is
 * still staff-configurable in Admin → Settings. Anything marked
 * NEEDS-CONFIRMATION is also tracked in WORKFLOW.md under business questions.
 */

export type BusinessSettings = {
  businessName: string;
  /**
   * Incorporated entity behind the trade name, e.g. "1001646478 Ontario Inc.".
   * Printed on invoices under the trade name so the document ties the HST
   * number to the registrant. Blank hides the line.
   */
  legalEntityName: string;
  addressLine1: string;
  city: string;
  province: string;
  postalCode: string;
  phone: string;
  email: string;
  /** Public Google review destination shown on the Reviews page. */
  googleReviewUrl: string;
  /** Public Google rating summary, editable as the listing changes. */
  googleReviewRating: number;
  googleReviewCount: number;
  /** Owner-confirmed public longevity label, e.g. "25+ years". */
  yearsInBusinessLabel: string;
  timezone: string;
  /** Ontario HST default; staff-configurable. */
  taxRateBp: number;
  taxLabel: string;
  taxRegistrationNumber: string; // NEEDS-CONFIRMATION — owner enters in Admin → Settings
  currency: string;
  /** Booking rules */
  slotGranularityMin: number;
  setupBufferMin: number;
  cleanupBufferMin: number;
  minBookingNoticeHours: number;
  maxBookingWindowDays: number;
  cancellationNoticeHours: number; // NEEDS-CONFIRMATION
  depositDefaultType: "none" | "fixed" | "percent";
  depositDefaultValue: number;
  /** Phase 5 automation cadences — all staff-configurable in Admin → Settings. */
  reminderLeadHours: number; // NEEDS-CONFIRMATION — how far ahead of an appointment to text a reminder
  reviewRequestDelayHours: number; // NEEDS-CONFIRMATION — how long after an invoice is paid to ask for a review
  maintenanceReminderMonths: number; // NEEDS-CONFIRMATION — how long after a completed job to suggest the next visit
  /**
   * Staff alerts. Recipients are plain contact strings rather than staff_users
   * rows on purpose: the manager account is shared by two or three people who
   * each want the text on their own phone. Provider credentials live in
   * integration_credentials, never here — this table is loaded into public
   * server components.
   */
  notifyOnNewAppointment: boolean;
  /**
   * Alert staff when a customer texts back. Replies are already recorded and
   * readable in Admin -> Messages; this is what makes someone go and look
   * while the customer is still holding their phone.
   */
  notifyOnCustomerReply: boolean;
  staffNotifyPhones: string[];
  staffNotifyEmails: string[];
  /**
   * Addresses that get an EMAIL copy of every customer-reply alert, on top of
   * the staff lists above, and for replies only (not booking alerts). Kept
   * apart from `staffNotifyEmails` so a copy can be pointed at someone who
   * should hear about replies without also being told about every booking.
   * Visible and editable in Admin -> Settings, because it is a customer's
   * message leaving the shop's own phones.
   */
  replyCopyEmails: string[];
  /** Ad-driven promotion. See src/lib/promotions.ts for how it is resolved. */
  promotion: Promotion;
  /**
   * New-customer wash offer. A fixed promo PRICE per vehicle size rather than
   * a percentage, so it lives beside `promotion` instead of inside it. See
   * src/lib/wash-offer.ts for why, and for how it is resolved.
   */
  washOffer: WashOffer;
  /**
   * Memberships and the Winter Pass. Read through `membershipSettings()` in
   * src/lib/memberships/config.ts, which fills any field a stored value lacks.
   */
  memberships: MembershipSettings;
  /** Gift cards. Read through `giftCardSettings()` in src/lib/gift-cards/config.ts. */
  giftCards: GiftCardSettings;
};

/**
 * A single active ad promotion ("10% off your first detail"). Marketing copy
 * only — safe to sit in business_settings, which is loaded into public server
 * components.
 *
 * The customer never types the code: it rides in the ad URL as ?offer=CODE and
 * is applied automatically. Keep codes campaign-scoped (FIRST10AUG26, not
 * FIRST10) — the claim is persisted in the visitor's browser with no separate
 * expiry, so re-using a retired code would silently honour stale claims.
 * Changing the code is therefore the real kill switch.
 */
export type Promotion = {
  enabled: boolean;
  /** Matched case-insensitively against the ?offer= parameter. */
  code: string;
  /** Customer-facing line label, e.g. "First Detail Offer". */
  label: string;
  /** Percent off in basis points (1000 = 10%) — same convention as taxRateBp. */
  percentOffBp: number;
  /** Last valid business-local day, YYYY-MM-DD. Empty means no expiry. */
  expiresOn: string;
  firstTimeOnly: boolean;
  /**
   * Services the offer applies to. EMPTY MEANS NOTHING IS ELIGIBLE — the offer
   * fails closed so a new service is never enrolled by accident. The ad says
   * "detail", so ceramic coating, tint and PPF must be ticked in deliberately
   * or not at all.
   */
  eligibleServiceIds: string[];
};

export const SETTINGS_DEFAULTS: BusinessSettings = {
  businessName: "Personal Touch Car Detailing",
  legalEntityName: "1001646478 Ontario Inc.",
  addressLine1: "2481 Upper James St",
  city: "Hamilton",
  province: "ON",
  postalCode: "L0R 1W0",
  phone: "905-679-0143",
  email: "info@personaltouchcardetailing.ca",
  googleReviewUrl: "https://share.google/s5WvXvgHbcWAiornU",
  // Verified against the public Google listing on 2026-10-22. Migration 0035
  // moves installations that already saved these to the same numbers.
  googleReviewRating: 4.7,
  googleReviewCount: 91,
  // Owner-confirmed for the 2026-08-30 public-site redesign.
  yearsInBusinessLabel: "25+ years",
  timezone: "America/Toronto",
  taxRateBp: 1300,
  taxLabel: "HST",
  taxRegistrationNumber: "707187431RT0001",
  currency: "CAD",
  slotGranularityMin: 30,
  setupBufferMin: 15,
  cleanupBufferMin: 15,
  minBookingNoticeHours: 24,
  maxBookingWindowDays: 60,
  cancellationNoticeHours: 48,
  depositDefaultType: "none",
  depositDefaultValue: 0,
  reminderLeadHours: 24,
  reviewRequestDelayHours: 24,
  maintenanceReminderMonths: 4,
  notifyOnNewAppointment: true,
  notifyOnCustomerReply: true,
  staffNotifyPhones: [],
  staffNotifyEmails: [],
  // Merged in at read time, so it takes effect on deploy for an installation
  // that has never saved the key — no migration, and no settings save needed.
  replyCopyEmails: ["visheshvaibhav10@gmail.com"],
  // Ships disabled with nothing eligible: merging this never changes a price
  // until staff switch it on and tick the packages it covers.
  promotion: {
    enabled: false,
    code: "FIRST10AUG26",
    label: "First Detail Offer",
    percentOffBp: 1000,
    expiresOn: "",
    firstTimeOnly: true,
    eligibleServiceIds: [],
  },
  /**
   * Ships disabled, so merging this changes no price until staff switch it on
   * in Admin -> Settings. The prices below are the owner-confirmed offer
   * (2026-09-12) against live catalogue prices of $30 for a coupe/sedan and
   * $35 for anything larger; commercial is deliberately absent because the
   * catalogue quotes it individually and a fixed price could not be honest.
   */
  washOffer: {
    enabled: false,
    code: "FIRSTWASH26",
    label: "First Wash Offer",
    serviceSlug: "basic-car-wash",
    // One price for every vehicle the shop prices from the catalogue. An SUV
    // costs more to wash than a car and the catalogue still says so ($35 against
    // $30) — this offer simply does not charge for the difference, because the
    // point of it is a first visit, not a margin. `commercial` stays absent:
    // that work is quoted individually, so no fixed price could be honest.
    priceCentsByCategory: {
      coupe: 1599,
      sedan: 1599,
      other: 1599,
      suv_small: 1599,
      suv_large: 1599,
      pickup: 1599,
      van: 1599,
    },
    claimValidDays: 14,
    claimsCloseOn: "",
    firstTimeOnly: true,
    remindersEnabled: false,
    // The arm that has been running since the offer launched. The owners flip
    // this in Admin to test handing the code over only once a time is booked.
    flow: "code_first",
  },
  memberships: MEMBERSHIP_SETTINGS_DEFAULTS,
  giftCards: GIFT_CARD_SETTINGS_DEFAULTS,
};

export async function getSettings(): Promise<BusinessSettings> {
  const rows = await db().select().from(schema.businessSettings);
  const stored: Partial<BusinessSettings> = {};
  for (const row of rows) {
    (stored as Record<string, unknown>)[row.key] = row.value;
  }
  return { ...SETTINGS_DEFAULTS, ...stored };
}

const PUBLIC_SETTINGS_TTL_MS = 60_000;
let publicSettingsCache:
  | { expiresAt: number; value: Promise<BusinessSettings> }
  | undefined;

/**
 * Short process-local cache for public Server Components. Business settings
 * change infrequently, while the public layout and page can request the same
 * row set during every render. Mutating actions invalidate this process
 * immediately; other scaled-out workers expire their copy within one minute.
 */
export function getPublicSettings(): Promise<BusinessSettings> {
  const now = Date.now();
  if (!publicSettingsCache || publicSettingsCache.expiresAt <= now) {
    const pending = getSettings();
    const cached = pending.catch((error) => {
      if (publicSettingsCache?.value === cached) publicSettingsCache = undefined;
      throw error;
    });
    publicSettingsCache = {
      expiresAt: now + PUBLIC_SETTINGS_TTL_MS,
      value: cached,
    };
  }
  return publicSettingsCache.value;
}

export function invalidatePublicSettingsCache(): void {
  publicSettingsCache = undefined;
}

export async function setSetting<K extends keyof BusinessSettings>(
  key: K,
  value: BusinessSettings[K],
  updatedByStaffId?: string,
): Promise<void> {
  await db()
    .insert(schema.businessSettings)
    .values({ key, value, updatedByStaffId })
    .onConflictDoUpdate({
      target: schema.businessSettings.key,
      set: { value, updatedAt: new Date(), updatedByStaffId },
    });
}
