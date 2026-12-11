"use server";

import { eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "@/db";
import type { CheckoutConfirmResult, CheckoutStartResult } from "@/components/helcim-checkout";
import { lookupGiftCard } from "@/lib/gift-cards/ledger";
import { beginGiftCardPurchase } from "@/lib/gift-cards/purchase";
import { confirmOnlineCheckout, toConfirmResult } from "@/lib/payments";
import { consumeRateLimit } from "@/lib/rate-limit";

const purchaseInput = z.object({
  amountCents: z.number().int().min(100).max(10_000_000),
  purchaser: z.object({
    firstName: z.string().trim().min(1).max(80),
    lastName: z.string().trim().max(80).default(""),
    email: z.string().trim().email().max(254),
    phone: z.string().trim().max(30).optional().nullable(),
  }),
  recipient: z.object({
    name: z.string().trim().min(1).max(120),
    email: z.string().trim().email().max(254).optional().nullable().or(z.literal("")),
  }),
  message: z.string().max(500).optional().nullable(),
  deliverOn: z.string().max(10).optional().nullable(),
  termsAccepted: z.boolean(),
  marketingConsent: z.boolean().optional(),
});

/**
 * Starts the card payment for a gift card. The amount is checked against the
 * shop's settings on the server; the browser only says which amount was
 * chosen. Rate-limited per visitor, because a payment form that sells
 * something emailed instantly is what card testers look for.
 */
export async function startGiftCardPurchaseAction(raw: unknown): Promise<CheckoutStartResult> {
  const rate = await consumeRateLimit("gift-card-checkout", { limit: 6, windowMs: 15 * 60_000 });
  if (!rate.allowed) return { ok: false, error: "Too many attempts. Please wait a few minutes and try again." };
  const parsed = purchaseInput.safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".") ?? "";
    if (field.includes("email")) return { ok: false, error: "Please check the email addresses." };
    return { ok: false, error: "Please fill in the highlighted details." };
  }
  try {
    const result = await beginGiftCardPurchase({
      ...parsed.data,
      recipient: { name: parsed.data.recipient.name, email: parsed.data.recipient.email || null },
    });
    if (!result.ok) return result;
    return { ok: true, checkoutId: result.checkoutId, checkoutToken: result.checkoutToken, amountCents: result.amountCents };
  } catch (error) {
    console.error("startGiftCardPurchaseAction failed", error);
    return { ok: false, error: "Something went wrong. Please try again." };
  }
}

/**
 * The browser's report that Helcim's form succeeded. Only a gift card checkout
 * can be confirmed here, and nothing is believed until the transaction is
 * re-read from Helcim — so knowing a checkout id buys nothing.
 */
export async function confirmGiftCardPaymentAction(checkoutId: string, eventMessage: string): Promise<CheckoutConfirmResult> {
  if (typeof checkoutId !== "string" || typeof eventMessage !== "string") return { ok: false, error: "Invalid request" };
  const [checkout] = await db()
    .select({ kind: schema.paymentCheckouts.kind, customerId: schema.paymentCheckouts.customerId })
    .from(schema.paymentCheckouts)
    .where(eq(schema.paymentCheckouts.id, checkoutId))
    .limit(1);
  if (!checkout || checkout.kind !== "gift_card") return { ok: false, error: "This payment could not be found" };
  const outcome = await confirmOnlineCheckout({ checkoutId, eventMessage, allowedCustomerIds: [checkout.customerId] });
  return toConfirmResult(outcome);
}

export type BalanceResult = { ok: true; balanceCents: number; initialCents: number } | { ok: false; error: string };

/** The public balance check. Says what is left and nothing about who owns it. */
export async function checkGiftCardBalanceAction(code: unknown): Promise<BalanceResult> {
  const rate = await consumeRateLimit("gift-card-balance", { limit: 10, windowMs: 15 * 60_000 });
  if (!rate.allowed) return { ok: false, error: "Too many attempts. Please wait a few minutes and try again." };
  const found = await lookupGiftCard(code);
  if (!found.ok) return found;
  return { ok: true, balanceCents: found.card.balanceCents, initialCents: found.card.initialCents };
}
