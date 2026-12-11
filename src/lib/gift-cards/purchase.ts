import { and, eq, gt, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { audit } from "@/lib/audit";
import { normalizeEmail } from "@/lib/email";
import { newId } from "@/lib/id";
import { formatCents } from "@/lib/money";
import { ensureOnlineSession, insertCheckout } from "@/lib/payments/checkouts";
import { normalizePhone } from "@/lib/phone";
import { getSettings } from "@/lib/settings";
import { localDateISO, zonedToUtc } from "@/lib/tz";
import { generateGiftCardCode } from "./codes";
import { giftCardSettings } from "./config";

export type GiftCardPurchaseInput = {
  amountCents: number;
  purchaser: { firstName: string; lastName: string; email: string; phone?: string | null };
  recipient: { name: string; email?: string | null };
  message?: string | null;
  /** "YYYY-MM-DD" in the business timezone, or null/today to send as soon as it is paid. */
  deliverOn?: string | null;
  termsAccepted: boolean;
  marketingConsent?: boolean;
};

export type GiftCardPurchaseResult =
  | { ok: true; checkoutId: string; checkoutToken: string; amountCents: number; giftCardId: string }
  | { ok: false; error: string };

/** A scheduled card goes out at 8am on the chosen day, shop time. */
const DELIVERY_HOUR = 8;
/** How far ahead a delivery can be scheduled. */
const MAX_SCHEDULE_DAYS = 366;

/**
 * Checks a purchase and works out when the card is delivered. Pure apart from
 * the clock, so the rules can be tested without a database.
 */
export function validateGiftCardPurchase(
  input: GiftCardPurchaseInput,
  config: ReturnType<typeof giftCardSettings>,
  timeZone: string,
  now = new Date(),
): { ok: true; deliverAt: Date } | { ok: false; error: string } {
  if (!config.salesOpen) return { ok: false, error: "Gift cards aren't available online right now. Please call us." };
  if (!input.termsAccepted) return { ok: false, error: "Please accept the gift card terms to continue." };
  if (!Number.isInteger(input.amountCents) || input.amountCents % 100 !== 0) {
    return { ok: false, error: "Choose a whole-dollar amount." };
  }
  if (input.amountCents < config.minCents || input.amountCents > config.maxCents) {
    return {
      ok: false,
      error: `Gift cards are ${formatCents(config.minCents).replace(/\.00$/, "")} to ${formatCents(config.maxCents).replace(/\.00$/, "")}.`,
    };
  }
  if (!input.purchaser.firstName.trim()) return { ok: false, error: "Please tell us your name." };
  if (!input.recipient.name.trim()) return { ok: false, error: "Who is the gift card for?" };

  const today = localDateISO(timeZone, 0, now.getTime());
  const day = input.deliverOn?.trim() || today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { ok: false, error: "Choose a valid delivery date." };
  if (day < today) return { ok: false, error: "The delivery date can't be in the past." };
  const latest = localDateISO(timeZone, MAX_SCHEDULE_DAYS * 86_400_000, now.getTime());
  if (day > latest) return { ok: false, error: "Choose a delivery date within the next year." };
  if (day === today) return { ok: true, deliverAt: now };
  const [y, m, d] = day.split("-").map(Number);
  return { ok: true, deliverAt: zonedToUtc(timeZone, y, m, d, DELIVERY_HOUR, 0) };
}

/**
 * Online purchase: a buyer record, an unpaid card with its code, and a
 * HelcimPay.js checkout for exactly the card's value. Nothing is taxed and no
 * invoice is raised (DECISIONS #60). The card holds money only once
 * `finalizeCheckout` confirms the payment with Helcim, and is emailed after.
 *
 * The buyer always becomes a NEW customer record. Matching a stranger to an
 * existing customer by email or phone from a public page is what #14 refuses;
 * staff merge duplicates by hand.
 */
export async function beginGiftCardPurchase(input: GiftCardPurchaseInput, now = new Date()): Promise<GiftCardPurchaseResult> {
  const settings = await getSettings();
  const config = giftCardSettings(settings);
  const checked = validateGiftCardPurchase(input, config, settings.timezone, now);
  if (!checked.ok) return checked;
  const purchaserEmail = normalizeEmail(input.purchaser.email);
  const recipientEmail = input.recipient.email?.trim() ? normalizeEmail(input.recipient.email) : null;

  // The same buyer can only spend so much in a day; a stolen card tends to
  // be run as many orders in quick succession.
  const [recent] = await db()
    .select({ cents: sql<number>`coalesce(sum(${schema.giftCards.initialCents}), 0)` })
    .from(schema.giftCards)
    .where(
      and(
        eq(schema.giftCards.purchaserEmail, purchaserEmail),
        eq(schema.giftCards.status, "active"),
        gt(schema.giftCards.createdAt, new Date(now.getTime() - 86_400_000)),
      ),
    );
  if (Number(recent?.cents ?? 0) + input.amountCents > config.dailyLimitCents) {
    return { ok: false, error: `For a larger order, please call us at ${settings.phone}.` };
  }

  const purchaserName = `${input.purchaser.firstName.trim()} ${input.purchaser.lastName.trim()}`.trim().slice(0, 120);
  const claim = await db().transaction(async (tx) => {
    const customerId = newId("cus");
    await tx.insert(schema.customers).values({
      id: customerId,
      firstName: input.purchaser.firstName.trim().slice(0, 80),
      lastName: input.purchaser.lastName.trim().slice(0, 80),
      email: purchaserEmail,
      phone: input.purchaser.phone?.trim() || null,
      phoneNormalized: normalizePhone(input.purchaser.phone),
      preferredContact: "email",
      tags: ["gift-card-buyer"],
      marketingConsent: Boolean(input.marketingConsent),
      marketingConsentAt: input.marketingConsent ? now : null,
      marketingConsentSource: input.marketingConsent ? "gift_card_purchase" : null,
    });
    const giftCardId = newId("gc");
    await tx.insert(schema.giftCards).values({
      id: giftCardId,
      code: generateGiftCardCode(),
      status: "pending_payment",
      initialCents: input.amountCents,
      balanceCents: 0,
      currency: settings.currency.toUpperCase(),
      purchaserCustomerId: customerId,
      purchaserName,
      purchaserEmail,
      recipientName: input.recipient.name.trim().slice(0, 120),
      recipientEmail,
      message: input.message?.trim().slice(0, 500) || null,
      deliverAt: checked.deliverAt,
      termsVersion: config.termsVersion,
    });
    const checkout = await insertCheckout(tx, {
      kind: "gift_card",
      channel: "online",
      customerId,
      amountCents: input.amountCents,
      currency: settings.currency,
      subject: { giftCardId },
      payments: [{ customerId, giftCardId, kind: "payment", amountCents: input.amountCents }],
    });
    await tx.update(schema.giftCards).set({ checkoutId: checkout.id }).where(eq(schema.giftCards.id, giftCardId));
    await audit(tx, {
      actorType: "customer",
      actorId: customerId,
      action: "gift_card.purchase_started",
      entityType: "gift_card",
      entityId: giftCardId,
      after: { amountCents: input.amountCents, deliverAt: checked.deliverAt.toISOString(), checkoutId: checkout.id },
    });
    return { checkout, giftCardId };
  });

  try {
    const { checkoutToken } = await ensureOnlineSession(claim.checkout, {
      lineItems: [
        {
          description: `${formatCents(input.amountCents, settings.currency).replace(/\.00$/, "")} gift card`,
          quantity: 1,
          unitPriceCents: input.amountCents,
        },
      ],
    });
    return {
      ok: true,
      checkoutId: claim.checkout.id,
      checkoutToken,
      amountCents: input.amountCents,
      giftCardId: claim.giftCardId,
    };
  } catch (error) {
    console.error("beginGiftCardPurchase could not open a Helcim session", error);
    return { ok: false, error: "Online payment is temporarily unavailable. Please try again shortly." };
  }
}
