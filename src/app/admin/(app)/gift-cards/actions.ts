"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireStaff, AuthError } from "@/lib/auth/session";
import { audit } from "@/lib/audit";
import { eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { sendInvoiceReceipt } from "@/lib/invoices";
import { formatGiftCardCode, maskGiftCardCode } from "@/lib/gift-cards/codes";
import { GIFT_CARD_SETTINGS_DEFAULTS, giftCardSettings } from "@/lib/gift-cards/config";
import { adjustGiftCard, lookupGiftCard, redeemGiftCard, voidGiftCard } from "@/lib/gift-cards/ledger";
import { resendGiftCard } from "@/lib/gift-cards/notify";
import { getSettings, setSetting } from "@/lib/settings";

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

async function guard<T>(fn: () => Promise<Result<T>>, label: string): Promise<Result<T>> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof AuthError) return { ok: false, error: error.message };
    console.error(`${label} failed`, error);
    return { ok: false, error: "Something went wrong" };
  }
}

/** The counter's first step: is this code good, and for how much? */
export async function checkGiftCardAction(code: unknown): Promise<Result<{ maskedCode: string; balanceCents: number; recipientName: string }>> {
  return guard<{ maskedCode: string; balanceCents: number; recipientName: string }>(async () => {
    await requireStaff("record_payments");
    const found = await lookupGiftCard(code);
    if (!found.ok) return found;
    if (found.card.balanceCents <= 0) return { ok: false, error: "This gift card has no balance left." };
    return {
      ok: true,
      maskedCode: maskGiftCardCode(found.card.code),
      balanceCents: found.card.balanceCents,
      recipientName: found.card.recipientName,
    };
  }, "checkGiftCardAction");
}

export async function applyGiftCardToInvoiceAction(raw: unknown): Promise<Result<{ amountCents: number; cardBalanceCents: number }>> {
  return guard<{ amountCents: number; cardBalanceCents: number }>(async () => {
    const staff = await requireStaff("record_payments");
    const parsed = z
      .object({
        invoiceId: z.string().min(1),
        code: z.string().min(1).max(40),
        amountCents: z.number().int().min(1).max(10_000_000).optional(),
        idempotencyKey: z.string().trim().min(8).max(200).regex(/^[A-Za-z0-9:_-]+$/),
      })
      .safeParse(raw);
    if (!parsed.success) return { ok: false, error: "Please check the gift card fields" };
    const settings = await getSettings();
    const result = await redeemGiftCard({
      invoiceId: parsed.data.invoiceId,
      code: parsed.data.code,
      amountCents: parsed.data.amountCents,
      idempotencyKey: parsed.data.idempotencyKey,
      actor: { type: "staff", id: staff.id },
      taxLabel: settings.taxLabel,
      currency: settings.currency,
    });
    if (!result.ok) return result;
    if (result.newlyApplied) {
      try {
        await sendInvoiceReceipt(parsed.data.invoiceId, result.amountCents);
      } catch (error) {
        console.error("gift card applied but receipt delivery failed", error);
      }
    }
    revalidatePath(`/admin/invoices/${parsed.data.invoiceId}`);
    revalidatePath("/admin/invoices");
    revalidatePath("/admin/gift-cards");
    return { ok: true, amountCents: result.amountCents, cardBalanceCents: result.cardBalanceCents };
  }, "applyGiftCardToInvoiceAction");
}

export async function resendGiftCardAction(raw: unknown): Promise<Result> {
  return guard(async () => {
    const staff = await requireStaff("manage_gift_cards");
    const parsed = z
      .object({ giftCardId: z.string().min(1), to: z.string().trim().email().max(254).optional().or(z.literal("")) })
      .safeParse(raw);
    if (!parsed.success) return { ok: false, error: "Enter a valid email address" };
    const result = await resendGiftCard({ giftCardId: parsed.data.giftCardId, to: parsed.data.to || null });
    if (!result.ok) return result;
    await audit(db(), {
      actorType: "staff",
      actorId: staff.id,
      action: "gift_card.resent",
      entityType: "gift_card",
      entityId: parsed.data.giftCardId,
      after: parsed.data.to ? { to: parsed.data.to } : { to: "address on file" },
    });
    revalidatePath(`/admin/gift-cards/${parsed.data.giftCardId}`);
    return { ok: true };
  }, "resendGiftCardAction");
}

export async function adjustGiftCardAction(raw: unknown): Promise<Result<{ balanceCents: number }>> {
  return guard<{ balanceCents: number }>(async () => {
    const staff = await requireStaff("manage_gift_cards");
    const parsed = z
      .object({ giftCardId: z.string().min(1), amountCents: z.number().int().min(-10_000_000).max(10_000_000), reason: z.string().trim().min(1).max(500) })
      .safeParse(raw);
    if (!parsed.success) return { ok: false, error: "An amount and a reason are required" };
    const result = await adjustGiftCard({ ...parsed.data, staffId: staff.id });
    revalidatePath(`/admin/gift-cards/${parsed.data.giftCardId}`);
    revalidatePath("/admin/gift-cards");
    return result;
  }, "adjustGiftCardAction");
}

export async function voidGiftCardAction(raw: unknown): Promise<Result> {
  return guard(async () => {
    const staff = await requireStaff("manage_gift_cards");
    const parsed = z.object({ giftCardId: z.string().min(1), reason: z.string().trim().min(1).max(500) }).safeParse(raw);
    if (!parsed.success) return { ok: false, error: "A reason is required" };
    const result = await voidGiftCard({ ...parsed.data, staffId: staff.id });
    revalidatePath(`/admin/gift-cards/${parsed.data.giftCardId}`);
    revalidatePath("/admin/gift-cards");
    return result;
  }, "voidGiftCardAction");
}

/** The full code, shown on request rather than printed on the page for anyone looking over a shoulder. */
export async function revealGiftCardCodeAction(giftCardId: unknown): Promise<Result<{ code: string }>> {
  return guard<{ code: string }>(async () => {
    const staff = await requireStaff("manage_gift_cards");
    if (typeof giftCardId !== "string") return { ok: false, error: "Invalid request" };
    const [card] = await db().select().from(schema.giftCards).where(eq(schema.giftCards.id, giftCardId)).limit(1);
    if (!card) return { ok: false, error: "Gift card not found" };
    await audit(db(), { actorType: "staff", actorId: staff.id, action: "gift_card.code_viewed", entityType: "gift_card", entityId: card.id });
    return { ok: true, code: formatGiftCardCode(card.code) };
  }, "revealGiftCardCodeAction");
}

export async function saveGiftCardSettingsAction(raw: unknown): Promise<Result> {
  return guard(async () => {
    const staff = await requireStaff("manage_gift_cards");
    const parsed = z
      .object({
        salesOpen: z.boolean(),
        presetDollars: z.array(z.number().int().min(1).max(10_000)).min(1).max(8),
        minDollars: z.number().int().min(1).max(10_000),
        maxDollars: z.number().int().min(1).max(10_000),
        dailyLimitDollars: z.number().int().min(1).max(100_000),
      })
      .safeParse(raw);
    if (!parsed.success) return { ok: false, error: "Please check the amounts" };
    const input = parsed.data;
    if (input.minDollars > input.maxDollars) return { ok: false, error: "The smallest amount must be below the largest" };
    if (input.dailyLimitDollars < input.maxDollars) return { ok: false, error: "The daily limit must be at least the largest amount" };
    if (input.presetDollars.some((d) => d < input.minDollars || d > input.maxDollars)) {
      return { ok: false, error: "Every suggested amount must sit between the smallest and largest" };
    }
    const settings = await getSettings();
    const before = giftCardSettings(settings);
    const next = {
      ...GIFT_CARD_SETTINGS_DEFAULTS,
      ...before,
      salesOpen: input.salesOpen,
      presetCents: [...new Set(input.presetDollars)].sort((a, b) => a - b).map((d) => d * 100),
      minCents: input.minDollars * 100,
      maxCents: input.maxDollars * 100,
      dailyLimitCents: input.dailyLimitDollars * 100,
    };
    await setSetting("giftCards", next, staff.id);
    await audit(db(), {
      actorType: "staff",
      actorId: staff.id,
      action: "settings.gift_cards_updated",
      entityType: "business_settings",
      entityId: "giftCards",
      before,
      after: next,
    });
    revalidatePath("/admin/gift-cards");
    revalidatePath("/gift-cards");
    return { ok: true };
  }, "saveGiftCardSettingsAction");
}
