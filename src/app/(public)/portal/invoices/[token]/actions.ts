"use server";

import { revalidatePath } from "next/cache";
import { resolveInvoiceToken, sendInvoiceReceipt } from "@/lib/invoices";
import { redeemGiftCard } from "@/lib/gift-cards/ledger";
import { getSettings } from "@/lib/settings";
import { beginInvoicesCheckout, confirmOnlineCheckout, toConfirmResult } from "@/lib/payments";
import { consumeRateLimit } from "@/lib/rate-limit";
import type { CheckoutConfirmResult, CheckoutStartResult } from "@/components/helcim-checkout";

/**
 * Starts (or resumes) the Helcim checkout for this invoice's balance. The
 * token is the customer's only credential; the amount always comes from the
 * ledger, never from the browser.
 */
export async function startInvoicePaymentAction(token: string): Promise<CheckoutStartResult> {
  const rate = await consumeRateLimit("invoice-checkout", { limit: 10, windowMs: 15 * 60_000 });
  if (!rate.allowed) return { ok: false, error: "Too many checkout attempts. Please wait and try again." };
  if (typeof token !== "string") return { ok: false, error: "Invalid request" };
  const resolved = await resolveInvoiceToken(token);
  if (!resolved) return { ok: false, error: "This link is no longer valid." };
  return beginInvoicesCheckout({
    invoiceIds: [resolved.invoice.id],
    allowedCustomerIds: [resolved.invoice.customerId],
  });
}

export async function confirmInvoicePaymentAction(
  token: string,
  checkoutId: string,
  eventMessage: string,
): Promise<CheckoutConfirmResult> {
  if (typeof token !== "string" || typeof checkoutId !== "string") return { ok: false, error: "Invalid request" };
  const resolved = await resolveInvoiceToken(token);
  if (!resolved) return { ok: false, error: "This link is no longer valid." };
  const outcome = await confirmOnlineCheckout({
    checkoutId,
    eventMessage,
    allowedCustomerIds: [resolved.invoice.customerId],
  });
  return toConfirmResult(outcome);
}

export type GiftCardPayResult =
  | { ok: true; amountCents: number; cardBalanceCents: number; invoiceBalanceCents: number }
  | { ok: false; error: string };

/**
 * The customer pays (part of) this invoice from a gift card. The invoice link
 * is the credential, as for a card payment; the code is the gift card's. Each
 * wrong code costs a try against a tight per-visitor limit, so the form can't
 * be used to hunt for valid codes.
 */
export async function payInvoiceWithGiftCardAction(token: string, code: string, idempotencyKey: string): Promise<GiftCardPayResult> {
  const rate = await consumeRateLimit("invoice-gift-card", { limit: 8, windowMs: 15 * 60_000 });
  if (!rate.allowed) return { ok: false, error: "Too many attempts. Please wait a few minutes and try again." };
  if (typeof token !== "string" || typeof code !== "string" || typeof idempotencyKey !== "string") {
    return { ok: false, error: "Invalid request" };
  }
  if (!/^[A-Za-z0-9:_-]{8,200}$/.test(idempotencyKey)) return { ok: false, error: "Invalid request" };
  const resolved = await resolveInvoiceToken(token);
  if (!resolved) return { ok: false, error: "This link is no longer valid." };
  const settings = await getSettings();
  try {
    const result = await redeemGiftCard({
      invoiceId: resolved.invoice.id,
      code,
      idempotencyKey,
      actor: { type: "customer" },
      allowedCustomerIds: [resolved.invoice.customerId],
      taxLabel: settings.taxLabel,
      currency: settings.currency,
    });
    if (!result.ok) return result;
    if (result.newlyApplied) {
      try {
        await sendInvoiceReceipt(resolved.invoice.id, result.amountCents);
      } catch (error) {
        console.error("gift card applied online but receipt delivery failed", error);
      }
    }
    revalidatePath(`/portal/invoices/${token}`);
    return {
      ok: true,
      amountCents: result.amountCents,
      cardBalanceCents: result.cardBalanceCents,
      invoiceBalanceCents: result.invoiceBalanceCents,
    };
  } catch (error) {
    console.error("payInvoiceWithGiftCardAction failed", error);
    return { ok: false, error: "Something went wrong. Please try again." };
  }
}
