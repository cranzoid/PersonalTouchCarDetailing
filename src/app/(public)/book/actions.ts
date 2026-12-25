"use server";

import { z } from "zod";
import { db } from "@/db";
import { getSettings } from "@/lib/settings";
import { priceBooking, PricingError } from "@/lib/pricing";
import { isFirstTimeDetailCustomer, resolveActivePromotion } from "@/lib/promotions";
import { activeWashOffer, washOfferPriceCents } from "@/lib/wash-offer";
import { claimBelongsTo, lookupClaim } from "@/lib/wash-offer-claims";
import { getAvailableSlots } from "@/lib/booking/availability";
import { createAppointment, BookingError, OfferChangedError } from "@/lib/booking/create";
import { appointmentWhenLabel } from "@/lib/appointment-time";
import { sendBookingConfirmation } from "@/lib/booking/confirmation";
import { formatCents } from "@/lib/money";
import { formatInZone } from "@/lib/tz";
import { VEHICLE_CATEGORIES, isQuoteOnlyVehicleCategory } from "@/lib/types";
import { consumeRateLimit } from "@/lib/rate-limit";
import { getAppBaseUrl } from "@/lib/urls";
import { sendAppointmentDepositRequest } from "@/lib/appointment-deposits";
import { notifyStaffOfNewAppointment } from "@/lib/staff-notifications";

const attributionSchema = z
  .object({
    source: z.string().max(100).optional(),
    medium: z.string().max(100).optional(),
    campaign: z.string().max(200).optional(),
    ad: z.string().max(200).optional(),
    keyword: z.string().max(200).optional(),
    landingPage: z.string().max(500).optional(),
    referrer: z.string().max(1000).optional(),
    utm: z.record(z.string(), z.string().max(500)).optional(),
    gclid: z.string().max(200).optional(),
    fbclid: z.string().max(200).optional(),
    firstTouch: z.record(z.string(), z.string().max(500)).optional(),
    lastTouch: z.record(z.string(), z.string().max(500)).optional(),
    // Unknown keys are stripped by this schema, so the ad offer has to be
    // declared here or it never reaches the server.
    offerCode: z.string().max(64).optional(),
    offerCapturedAt: z.string().max(40).optional(),
  })
  .optional();

/**
 * The public booking flow refuses a quote-only vehicle category outright. The
 * wizard already blocks it, but this is the rule and the wizard is only the UI:
 * a hand-built request must not be able to buy a commercial job at the sedan
 * price plus a delta. Staff booking and invoicing are unaffected — they price
 * commercial work by hand, which is the whole point.
 */
const QUOTE_ONLY_VEHICLE_MESSAGE =
  "Commercial vehicles are quoted individually. Please request a quote and we will come back with a price and a time.";

const slotsInputSchema = z.object({
  dateISO: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  serviceIds: z.array(z.string()).min(1).max(5),
  addonIds: z.array(z.string()).max(10),
  vehicleCategory: z.enum(VEHICLE_CATEGORIES),
  perkOptIn: z.boolean().optional(),
});

export type SlotsResult =
  | { ok: true; slots: { startMs: number; label: string }[]; totalCents: number; durationMin: number }
  | { ok: false; error: string };

export type PromoCodeResult =
  | {
      ok: true;
      promo: { code: string; label: string; percentOffBp: number; eligibleServiceIds: string[] };
    }
  | { ok: false; error: string };

/**
 * Looks up a coupon code the customer typed. Advisory, like every price in the
 * wizard: submitBookingAction resolves the code again from scratch.
 */
export async function checkPromoCodeAction(raw: unknown): Promise<PromoCodeResult> {
  const rate = await consumeRateLimit("booking-promo-code", { limit: 20, windowMs: 10 * 60_000 });
  if (!rate.allowed) return { ok: false, error: "Too many tries. Please wait a few minutes." };
  const parsed = z.string().trim().min(1).max(64).safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Enter your coupon code." };
  try {
    const promo = resolveActivePromotion(await getSettings(), parsed.data);
    if (!promo) return { ok: false, error: "We don't recognise that code, or it has ended." };
    return {
      ok: true,
      promo: {
        code: promo.code,
        label: promo.label,
        percentOffBp: promo.percentOffBp,
        eligibleServiceIds: promo.eligibleServiceIds,
      },
    };
  } catch {
    return { ok: false, error: "Could not check that code. Please try again." };
  }
}

export async function getSlotsAction(raw: unknown): Promise<SlotsResult> {
  const rate = await consumeRateLimit("booking-slots", { limit: 60, windowMs: 5 * 60_000 });
  if (!rate.allowed) return { ok: false, error: "Too many availability requests. Please wait a moment." };
  const parsed = slotsInputSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "Invalid request" };
  const input = parsed.data;
  if (isQuoteOnlyVehicleCategory(input.vehicleCategory)) return { ok: false, error: QUOTE_ONLY_VEHICLE_MESSAGE };
  try {
    const settings = await getSettings();
    const pricing = await priceBooking({ ...input, settings });
    const slots = await getAvailableSlots({
      dateISO: input.dateISO,
      workDurationMin: pricing.durationMin,
      settings,
      requiredSkills: pricing.requiredSkills,
    });
    return {
      ok: true,
      totalCents: pricing.totalCents,
      durationMin: pricing.durationMin,
      slots: slots.map((s) => ({
        startMs: s.start,
        label: formatInZone(new Date(s.start), settings.timezone, {
          hour: "numeric",
          minute: "2-digit",
        }),
      })),
    };
  } catch (err) {
    if (err instanceof PricingError) return { ok: false, error: err.message };
    console.error("getSlotsAction failed", err);
    return { ok: false, error: "Could not load availability. Please try again." };
  }
}

const bookingInputSchema = z.object({
  serviceIds: z.array(z.string()).min(1).max(5),
  addonIds: z.array(z.string()).max(10),
  vehicleCategory: z.enum(VEHICLE_CATEGORIES),
  dateISO: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /**
   * Absent for a service the shop schedules by hand — the customer picked a
   * date and we will call them about the time. Present or not, the server
   * decides: a coating booked with a start time is still booked date-only.
   */
  startMs: z.number().int().positive().optional(),
  customer: z.object({
    firstName: z.string().trim().min(1).max(100),
    lastName: z.string().trim().min(1).max(100),
    email: z.string().trim().email().max(200).optional().or(z.literal("").transform(() => undefined)),
    phone: z.string().trim().min(7).max(30).optional().or(z.literal("").transform(() => undefined)),
    preferredContact: z.enum(["email", "sms", "phone"]).default("email"),
  }),
  vehicle: z.object({
    year: z.coerce.number().int().min(1950).max(2030).optional(),
    make: z.string().trim().min(1).max(60),
    model: z.string().trim().min(1).max(60),
    category: z.enum(VEHICLE_CATEGORIES),
    colour: z.string().trim().max(40).optional(),
  }),
  customerNotes: z.string().trim().max(2000).optional(),
  policiesAccepted: z.literal(true),
  attribution: attributionSchema,
  /** Offer the browser claims to have arrived on. Validated server-side. */
  promoCode: z.string().trim().max(64).optional(),
  /**
   * What the customer was shown. If the server computes anything else the
   * booking is refused rather than silently repriced.
   */
  expectedDiscountCents: z.number().int().min(0).max(10_000_000).optional(),
  /** The customer ticked the extra their bundle unlocks. Re-checked server-side. */
  perkOptIn: z.boolean().optional(),
  /**
   * A new-customer wash code the visitor is carrying. Only ever a claim: the
   * server resolves it, checks it is live, checks it belongs to the phone
   * number on this booking, and prices it from settings.
   */
  washClaimCode: z.string().trim().max(64).optional(),
});

export type BookingResult =
  | {
      ok: true;
      appointmentId: string;
      status: string;
      whenLabel: string;
      /** The customer booked a date and the shop owes them a time. */
      timeToBeConfirmed: boolean;
      totalLabel: string;
      depositLabel: string | null;
      depositUrl: string | null;
      /** Optional prepayment link for a booking that needs no deposit. */
      payAheadUrl: string | null;
      confirmationDelivery: Array<"email" | "sms">;
    }
  | {
      /**
       * The offer no longer applies. Nothing was booked — the wizard shows the
       * corrected total and the customer confirms again.
       */
      ok: false;
      kind: "offer_changed";
      error: string;
      totals: {
        subtotalCents: number;
        discountCents: number;
        taxCents: number;
        totalCents: number;
      };
    }
  | { ok: false; kind?: undefined; error: string };

export async function submitBookingAction(raw: unknown): Promise<BookingResult> {
  const rate = await consumeRateLimit("booking-submit", { limit: 5, windowMs: 60 * 60_000 });
  if (!rate.allowed) return { ok: false, error: "Too many booking attempts. Please try again later or call us." };
  const parsed = bookingInputSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: "Please check the form — some fields are missing or invalid." };
  }
  const input = parsed.data;
  if (isQuoteOnlyVehicleCategory(input.vehicleCategory)) return { ok: false, error: QUOTE_ONLY_VEHICLE_MESSAGE };
  try {
    const settings = await getSettings();
    // Server-side authority: recompute price/duration; never trust the client.
    // The browser supplies only a claimed offer code — the percentage, the
    // eligible services and the resulting cents all come from settings.
    const claimed = input.promoCode ?? input.attribution?.offerCode;
    let promo = resolveActivePromotion(settings, claimed);
    const codeEnded = !!input.promoCode && !promo;
    if (promo?.firstTimeOnly && !(await isFirstTimeDetailCustomer(db(), input.customer, promo.eligibleServiceIds))) {
      promo = null;
    }

    // The new-customer wash offer. The code is worth nothing on its own: it has
    // to resolve to a live claim AND belong to the phone number booking the
    // appointment, so a code shared publicly buys nobody else a wash. The
    // authoritative re-check happens again inside the booking transaction.
    const offer = activeWashOffer(settings);
    const claimLookup = offer && input.washClaimCode
      ? await lookupClaim(db(), offer.code, input.washClaimCode)
      : null;
    const washOffer =
      offer && claimLookup?.ok && claimBelongsTo(claimLookup.claim, input.customer) ? offer : null;

    const pricing = await priceBooking({
      serviceIds: input.serviceIds,
      addonIds: input.addonIds,
      vehicleCategory: input.vehicleCategory,
      settings,
      promo,
      washOffer,
      perkOptIn: input.perkOptIn,
    });

    // The customer must never be charged a total they were not shown. If the
    // offer moved between page load and submit, stop and re-confirm.
    if (
      input.expectedDiscountCents !== undefined &&
      input.expectedDiscountCents !== pricing.discountCents
    ) {
      return {
        ok: false,
        kind: "offer_changed",
        error:
          pricing.discountCents === 0 && codeEnded
            ? "That coupon code has ended. Please review the updated total."
            : pricing.discountCents === 0
            ? washOfferMismatchReason(input, offer, claimLookup, washOffer !== null)
            : "The offer changed while you were booking. Please review the updated total.",
        totals: {
          subtotalCents: pricing.subtotalCents,
          discountCents: pricing.discountCents,
          taxCents: pricing.taxCents,
          totalCents: pricing.totalCents,
        },
      };
    }
    // Validate external-link configuration before committing a booking that
    // requires online confirmation, avoiding an orphaned unpaid reservation.
    const baseUrl = pricing.totalCents > 0 ? getAppBaseUrl() : null;
    const result = await createAppointment({
      customer: input.customer,
      vehicle: input.vehicle,
      pricing,
      dateISO: input.dateISO,
      startMs: input.startMs ?? null,
      customerNotes: input.customerNotes,
      attribution: pricing.promoCode && promo
        ? {
            ...input.attribution,
            promo: {
              code: promo.code,
              label: promo.label,
              percentOffBp: promo.percentOffBp,
              at: new Date().toISOString(),
            },
          }
        : input.attribution,
      policiesAccepted: input.policiesAccepted,
      settings,
      promo: pricing.promoCode === promo?.code ? promo : null,
      washClaim:
        washOffer && pricing.promoCode === washOffer.code && input.washClaimCode
          ? { offer: washOffer, code: input.washClaimCode }
          : null,
    });

    // Formatted from what was stored, not from what was submitted: a coating
    // is booked date-only whatever start time the request carried, and the
    // customer must be told the same thing the appointment record says.
    const whenLabel = appointmentWhenLabel(result, settings.timezone, {
      weekday: "long",
      month: "long",
      day: "numeric",
    });

    let depositUrl: string | null = null;
    const payAheadUrl =
      pricing.depositRequiredCents <= 0 && result.depositAccessToken && baseUrl
        ? `${baseUrl}/portal/deposits/${result.depositAccessToken}`
        : null;
    let delivery: Array<"email" | "sms"> = [];
    try {
      if (pricing.depositRequiredCents > 0) {
        if (!result.depositAccessToken || !baseUrl) {
          throw new Error("Deposit-required booking did not create an access token");
        }
        depositUrl = `${baseUrl}/portal/deposits/${result.depositAccessToken}`;
        const request = await sendAppointmentDepositRequest(result.appointmentId, depositUrl);
        if (request.sent && request.channel) delivery.push(request.channel);
      } else {
        // Only deposit-free bookings are confirmed immediately. Deposit-backed
        // bookings receive their confirmation after payment succeeds.
        delivery = await sendBookingConfirmation({
          appointmentId: result.appointmentId,
          customerId: result.customerId,
          recipient: input.customer,
          firstName: input.customer.firstName,
          appointment: result,
          services: pricing.lines.map((l) => l.description),
          vehicle: `${input.vehicle.make} ${input.vehicle.model}`,
          settings,
        });
      }
    } catch {
      // The secure link remains visible in the success UI even when message
      // delivery is unavailable; a messaging outage must not duplicate a booking.
      console.error("Booking created but customer message could not be queued");
    }

    // Staff alert is independent of the customer message: the owner still wants
    // to know about the booking even if the customer's confirmation bounced.
    try {
      await notifyStaffOfNewAppointment(result.appointmentId);
    } catch {
      console.error("Booking created but staff alert could not be queued");
    }

    return {
      ok: true,
      appointmentId: result.appointmentId,
      status: result.status,
      whenLabel,
      timeToBeConfirmed: result.timeToBeConfirmed,
      totalLabel: formatCents(pricing.totalCents),
      depositLabel:
        pricing.depositRequiredCents > 0 ? formatCents(pricing.depositRequiredCents) : null,
      depositUrl,
      payAheadUrl,
      confirmationDelivery: delivery,
    };
  } catch (err) {
    // Lost the eligibility re-check inside the booking transaction: nothing was
    // written, so re-price without the offer and let the customer confirm the
    // real total.
    if (err instanceof OfferChangedError) {
      try {
        const settings = await getSettings();
        const repriced = await priceBooking({
          serviceIds: input.serviceIds,
          addonIds: input.addonIds,
          vehicleCategory: input.vehicleCategory,
          settings,
          perkOptIn: input.perkOptIn,
        });
        return {
          ok: false,
          kind: "offer_changed",
          error: err.message,
          totals: {
            subtotalCents: repriced.subtotalCents,
            discountCents: repriced.discountCents,
            taxCents: repriced.taxCents,
            totalCents: repriced.totalCents,
          },
        };
      } catch {
        return { ok: false, error: err.message };
      }
    }
    if (err instanceof PricingError || err instanceof BookingError) {
      return { ok: false, error: err.message };
    }
    console.error("submitBookingAction failed", err);
    return { ok: false, error: "Something went wrong creating your booking. Please try again." };
  }
}

/**
 * Why the wash offer did not come off, in words the customer can act on.
 *
 * Deliberately vague about one thing only: it never says "you are already a
 * customer" before a booking is attempted, because that would answer a question
 * the browser is not entitled to ask (DECISIONS.md #14). By the time this runs
 * the person has typed their own name, vehicle and contact details, so telling
 * them the offer is for first-time customers reveals nothing they did not
 * already know about themselves.
 */
function washOfferMismatchReason(
  input: { washClaimCode?: string; vehicleCategory: (typeof VEHICLE_CATEGORIES)[number] },
  offer: ReturnType<typeof activeWashOffer>,
  claim: Awaited<ReturnType<typeof lookupClaim>> | null,
  /** False when the claim is live but was issued to a different contact. */
  belongsToBooker: boolean,
): string {
  if (!input.washClaimCode || !offer) {
    return "This offer does not apply to this booking — it is for first-time detailing customers. Please review the updated total.";
  }
  if (!claim || !claim.ok) {
    if (claim?.reason === "expired") {
      return "That offer code has expired. Please review the updated total, or call us and we will see what we can do.";
    }
    if (claim?.reason === "spent") {
      return "That offer code has already been used. Please review the updated total.";
    }
    return "We could not find that offer code. Please review the updated total.";
  }
  if (washOfferPriceCents(offer, input.vehicleCategory) === null) {
    return "This offer does not cover that vehicle type, so it has not been applied. Please review the updated total.";
  }
  if (!belongsToBooker) {
    // The most likely mistake by far — a typo in a pre-filled phone number, or
    // a code passed to a friend. Say which it is rather than leaving them to
    // guess why the price moved.
    return "This code is tied to the mobile number it was sent to. Use that number, or call us and we will sort it out.";
  }
  return "This offer applies to a first wash for a new customer, so it has not been applied to this booking. Please review the updated total.";
}
