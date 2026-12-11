import { and, desc, eq, inArray } from "drizzle-orm";
import { db, schema, type Db } from "@/db";
import { audit } from "@/lib/audit";
import { newId } from "@/lib/id";
import { recalculateInvoiceStatus, resolvePaymentTax, summarizePayments } from "@/lib/invoices";
import { formatCents } from "@/lib/money";
import { closeCheckout, reconcileOverlappingInvoiceCheckouts } from "@/lib/payments/checkouts";
import { normalizeGiftCardCode } from "./codes";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type GiftCardRow = typeof schema.giftCards.$inferSelect;

export class GiftCardError extends Error {}

/** Who is spending the card: a member of staff at the counter, or the customer online. */
export type GiftCardActor = { type: "staff"; id: string } | { type: "customer" };

/* ------------------------------------------------------------------ */
/* Looking a card up                                                    */
/* ------------------------------------------------------------------ */

/**
 * What a typed code is worth, for the counter and the public balance page.
 * A code that is malformed, unknown, unpaid or voided all read the same to a
 * stranger — "not a valid code" — so the page is no oracle for which codes
 * exist.
 */
export async function lookupGiftCard(rawCode: unknown): Promise<
  { ok: true; card: GiftCardRow } | { ok: false; error: string }
> {
  const code = normalizeGiftCardCode(rawCode);
  if (!code) return { ok: false, error: "That isn't a valid gift card code. Check it and try again." };
  const [card] = await db().select().from(schema.giftCards).where(eq(schema.giftCards.code, code)).limit(1);
  if (!card || card.status !== "active") {
    return { ok: false, error: "That isn't a valid gift card code. Check it and try again." };
  }
  return { ok: true, card };
}

/**
 * Invoices that bill a membership — a monthly period, the sign-up month or an
 * upgrade. The owners' rule: a gift card pays for services, never for a
 * membership.
 */
export async function isMembershipInvoice(tx: Pick<Db, "select">, invoiceId: string): Promise<boolean> {
  const [period] = await tx
    .select({ id: schema.membershipPeriods.id })
    .from(schema.membershipPeriods)
    .where(eq(schema.membershipPeriods.invoiceId, invoiceId))
    .limit(1);
  if (period) return true;
  const [membershipCheckout] = await tx
    .select({ id: schema.paymentCheckouts.id })
    .from(schema.payments)
    .innerJoin(schema.paymentCheckouts, eq(schema.paymentCheckouts.id, schema.payments.checkoutId))
    .where(
      and(
        eq(schema.payments.invoiceId, invoiceId),
        inArray(schema.paymentCheckouts.kind, ["membership_signup", "membership_charge", "membership_upgrade"]),
      ),
    )
    .limit(1);
  return Boolean(membershipCheckout);
}

/* ------------------------------------------------------------------ */
/* Spending a card on an invoice                                       */
/* ------------------------------------------------------------------ */

export type RedeemResult =
  | { ok: false; error: string }
  | {
      ok: true;
      amountCents: number;
      cardBalanceCents: number;
      invoiceBalanceCents: number;
      invoiceStatus: string;
      /** False when this was a retry of a redemption that had already landed. */
      newlyApplied: boolean;
    };

const NOT_PAYABLE = new Set(["cancelled", "refunded", "paid"]);

/**
 * Pays an invoice from a gift card: as much as the card holds, up to what is
 * owing (or `amountCents`, if staff typed a smaller figure).
 *
 * "gift_card" is a taxable method, like a card (DECISIONS #60): the card was
 * sold with no tax, so the tax on what it buys is collected here. An invoice a
 * cash payment has already stripped of tax therefore cannot take a gift card,
 * for the same reason it cannot take a card (#18).
 *
 * Locks the invoice, then the card. Two tills spending one card at once queue
 * on the card row, and the second sees the first one's balance.
 */
export async function redeemGiftCard(input: {
  invoiceId: string;
  code: unknown;
  /** Omit to use as much of the card as the invoice needs. */
  amountCents?: number;
  idempotencyKey: string;
  actor: GiftCardActor;
  /** For the customer path: the invoice must belong to one of these. */
  allowedCustomerIds?: string[];
  taxLabel: string;
  currency: string;
}): Promise<RedeemResult> {
  const code = normalizeGiftCardCode(input.code);
  if (!code) return { ok: false, error: "That isn't a valid gift card code. Check it and try again." };
  const customerFacing = input.actor.type === "customer";

  // An online card checkout for this invoice may already be open for the full
  // balance. Settle it with Helcim first (it may have been paid a moment ago);
  // whatever is still unpaid is closed below, so the customer is never asked
  // to pay a total the gift card has just reduced.
  await reconcileOverlappingInvoiceCheckouts([input.invoiceId]);

  try {
    return await db().transaction(async (tx): Promise<RedeemResult> => {
      const [invoice] = await tx.select().from(schema.invoices).where(eq(schema.invoices.id, input.invoiceId)).for("update");
      if (!invoice) return { ok: false, error: "Invoice not found." };
      if (input.allowedCustomerIds && !input.allowedCustomerIds.includes(invoice.customerId)) {
        return { ok: false, error: "Invoice not found." };
      }

      const [existing] = await tx
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.idempotencyKey, input.idempotencyKey))
        .limit(1);
      if (existing) {
        if (existing.invoiceId !== invoice.id || existing.provider !== "gift_card" || existing.kind !== "payment") {
          return { ok: false, error: "That request was already used for a different payment. Refresh and try again." };
        }
        const [card] = await tx.select().from(schema.giftCards).where(eq(schema.giftCards.id, existing.giftCardId!)).limit(1);
        const payments = await tx.select().from(schema.payments).where(eq(schema.payments.invoiceId, invoice.id));
        const summary = summarizePayments(invoice.totalCents, invoice.depositAppliedCents, payments);
        return {
          ok: true,
          amountCents: existing.amountCents,
          cardBalanceCents: card?.balanceCents ?? 0,
          invoiceBalanceCents: summary.balanceCents,
          invoiceStatus: invoice.status,
          newlyApplied: false,
        };
      }

      if (NOT_PAYABLE.has(invoice.status) || (customerFacing && invoice.status === "draft")) {
        return { ok: false, error: invoice.status === "paid" ? "This invoice is already paid." : `A ${invoice.status.replaceAll("_", " ")} invoice can't take a payment.` };
      }
      if (await isMembershipInvoice(tx, invoice.id)) {
        return { ok: false, error: "Gift cards can't be used for membership payments." };
      }

      // A card payment waiting at the shop's terminal for this invoice would
      // be for the old balance.
      const pendingTerminal = await tx
        .select({ id: schema.payments.id })
        .from(schema.payments)
        .where(
          and(
            eq(schema.payments.invoiceId, invoice.id),
            eq(schema.payments.status, "pending"),
            eq(schema.payments.provider, "helcim_terminal"),
          ),
        )
        .limit(1);
      if (pendingTerminal.length > 0) {
        return { ok: false, error: "A card payment for this invoice is in progress at the terminal. Finish or cancel it first." };
      }

      const [card] = await tx.select().from(schema.giftCards).where(eq(schema.giftCards.code, code)).for("update");
      if (!card || card.status !== "active") {
        return { ok: false, error: "That isn't a valid gift card code. Check it and try again." };
      }
      if (card.balanceCents <= 0) return { ok: false, error: "This gift card has no balance left." };

      const payments = await tx.select().from(schema.payments).where(eq(schema.payments.invoiceId, invoice.id));
      const tax = resolvePaymentTax({
        invoice,
        method: "gift_card",
        taxLabel: input.taxLabel,
        alreadyPaidAgainst: payments.some((p) => p.status === "succeeded"),
      });
      if (!tax.ok) {
        return {
          ok: false,
          error: customerFacing
            ? "This invoice can't be paid with a gift card online. Please call us and we'll sort it out."
            : tax.conflict,
        };
      }
      const summary = summarizePayments(tax.totalCents, invoice.depositAppliedCents, payments);
      if (summary.balanceCents <= 0) return { ok: false, error: "Nothing is owing on this invoice." };

      let amountCents = Math.min(summary.balanceCents, card.balanceCents);
      if (input.amountCents !== undefined) {
        if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) return { ok: false, error: "Enter an amount to apply." };
        if (input.amountCents > card.balanceCents) {
          return { ok: false, error: `The card only holds ${formatCents(card.balanceCents, input.currency)}.` };
        }
        if (input.amountCents > summary.balanceCents) {
          return { ok: false, error: `That is more than the balance due (${formatCents(summary.balanceCents, input.currency)}).` };
        }
        amountCents = input.amountCents;
      }

      // Unpaid online checkouts for this invoice were for the old balance.
      const holders = await tx
        .selectDistinct({ checkoutId: schema.payments.checkoutId })
        .from(schema.payments)
        .where(and(eq(schema.payments.invoiceId, invoice.id), eq(schema.payments.status, "pending")));
      for (const holder of holders) {
        if (holder.checkoutId) {
          await closeCheckout(tx, holder.checkoutId, "expired", "The balance changed: a gift card was applied");
        }
      }

      const now = new Date();
      if (tax.changes) {
        await tx
          .update(schema.invoices)
          .set({ ...tax.changes, updatedAt: now })
          .where(eq(schema.invoices.id, invoice.id));
      }

      const paymentId = newId("pay");
      await tx.insert(schema.payments).values({
        id: paymentId,
        invoiceId: invoice.id,
        customerId: invoice.customerId,
        provider: "gift_card",
        providerRef: card.code.slice(-4),
        giftCardId: card.id,
        idempotencyKey: input.idempotencyKey,
        kind: "payment",
        amountCents,
        status: "succeeded",
        receivedAt: now,
        recordedByStaffId: input.actor.type === "staff" ? input.actor.id : null,
      });
      const balanceAfter = card.balanceCents - amountCents;
      await tx
        .update(schema.giftCards)
        .set({ balanceCents: balanceAfter, updatedAt: now })
        .where(eq(schema.giftCards.id, card.id));
      await tx.insert(schema.giftCardEntries).values({
        id: newId("gce"),
        giftCardId: card.id,
        kind: "redeem",
        amountCents: -amountCents,
        balanceAfterCents: balanceAfter,
        invoiceId: invoice.id,
        paymentId,
        staffId: input.actor.type === "staff" ? input.actor.id : null,
      });

      const { status, balanceCents } = await recalculateInvoiceStatus(tx, invoice.id);
      await audit(tx, {
        actorType: input.actor.type,
        actorId: input.actor.type === "staff" ? input.actor.id : null,
        action: "invoice.payment_recorded",
        entityType: "invoice",
        entityId: invoice.id,
        after: {
          method: "gift_card",
          amountCents,
          status,
          giftCardId: card.id,
          taxTreatment: tax.changes?.taxTreatment ?? invoice.taxTreatment,
        },
      });
      await audit(tx, {
        actorType: input.actor.type,
        actorId: input.actor.type === "staff" ? input.actor.id : null,
        action: "gift_card.redeemed",
        entityType: "gift_card",
        entityId: card.id,
        after: { invoiceId: invoice.id, amountCents, balanceAfterCents: balanceAfter },
      });
      return {
        ok: true,
        amountCents,
        cardBalanceCents: balanceAfter,
        invoiceBalanceCents: balanceCents,
        invoiceStatus: status,
        newlyApplied: true,
      };
    });
  } catch (error) {
    if (error instanceof GiftCardError) return { ok: false, error: error.message };
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* Refunds back onto a card                                            */
/* ------------------------------------------------------------------ */

/**
 * How much of an invoice was paid by gift card and is still refundable to
 * each card. Money that came off a gift card goes back onto it, never out as
 * cash: the owners do not refund gift cards, and a cash refund of card-paid
 * work would be exactly that.
 */
export function giftCardRefundSources(
  payments: { id: string; kind: string; status: string; provider: string; amountCents: number; giftCardId: string | null }[],
): { giftCardId: string; refundableCents: number }[] {
  const byCard = new Map<string, number>();
  for (const p of payments) {
    if (p.provider !== "gift_card" || !p.giftCardId) continue;
    if (p.kind === "payment" && p.status === "succeeded") byCard.set(p.giftCardId, (byCard.get(p.giftCardId) ?? 0) + p.amountCents);
    if (p.kind === "refund" && p.status === "succeeded") byCard.set(p.giftCardId, (byCard.get(p.giftCardId) ?? 0) - p.amountCents);
  }
  return [...byCard.entries()]
    .map(([giftCardId, refundableCents]) => ({ giftCardId, refundableCents }))
    .filter((s) => s.refundableCents > 0);
}

/**
 * Credits part of an invoice paid by gift card back onto the card. The caller
 * holds the invoice lock and has checked the amount against what the invoice
 * can refund at all; this checks it against what each card put in.
 */
export async function refundInvoiceToGiftCard(
  tx: Tx,
  input: {
    invoice: typeof schema.invoices.$inferSelect;
    amountCents: number;
    idempotencyKey: string;
    staffId: string;
    reason: string;
    currency: string;
  },
): Promise<{ ok: true; status: string } | { ok: false; error: string }> {
  const payments = await tx.select().from(schema.payments).where(eq(schema.payments.invoiceId, input.invoice.id));
  const sources = giftCardRefundSources(payments);
  const total = sources.reduce((sum, s) => sum + s.refundableCents, 0);
  if (input.amountCents > total) {
    return { ok: false, error: `Only ${formatCents(total, input.currency)} was paid by gift card and can go back onto one` };
  }
  const source = sources.find((s) => s.refundableCents >= input.amountCents);
  if (!source) {
    const largest = Math.max(0, ...sources.map((s) => s.refundableCents));
    return { ok: false, error: `This invoice was paid with more than one gift card; refund at most ${formatCents(largest, input.currency)} per request` };
  }
  const [card] = await tx.select().from(schema.giftCards).where(eq(schema.giftCards.id, source.giftCardId)).for("update");
  if (!card) return { ok: false, error: "Gift card not found" };
  if (card.status === "void") return { ok: false, error: "That gift card was voided, so nothing can be put back on it" };

  const now = new Date();
  const paymentId = newId("pay");
  await tx.insert(schema.payments).values({
    id: paymentId,
    invoiceId: input.invoice.id,
    customerId: input.invoice.customerId,
    provider: "gift_card",
    providerRef: card.code.slice(-4),
    giftCardId: card.id,
    idempotencyKey: input.idempotencyKey,
    kind: "refund",
    amountCents: input.amountCents,
    status: "succeeded",
    receivedAt: now,
    recordedByStaffId: input.staffId,
  });
  const balanceAfter = card.balanceCents + input.amountCents;
  await tx.update(schema.giftCards).set({ balanceCents: balanceAfter, updatedAt: now }).where(eq(schema.giftCards.id, card.id));
  await tx.insert(schema.giftCardEntries).values({
    id: newId("gce"),
    giftCardId: card.id,
    kind: "refund",
    amountCents: input.amountCents,
    balanceAfterCents: balanceAfter,
    invoiceId: input.invoice.id,
    paymentId,
    staffId: input.staffId,
    note: input.reason,
  });
  const { status } = await recalculateInvoiceStatus(tx, input.invoice.id);
  await audit(tx, {
    actorType: "staff",
    actorId: input.staffId,
    action: "invoice.refunded",
    entityType: "invoice",
    entityId: input.invoice.id,
    after: { method: "gift_card", amountCents: input.amountCents, status, giftCardId: card.id },
    reason: input.reason,
  });
  return { ok: true, status };
}

/* ------------------------------------------------------------------ */
/* Staff corrections                                                    */
/* ------------------------------------------------------------------ */

/** Adds to or takes from a balance by hand, with a reason. Never below zero. */
export async function adjustGiftCard(input: {
  giftCardId: string;
  amountCents: number;
  reason: string;
  staffId: string;
}): Promise<{ ok: true; balanceCents: number } | { ok: false; error: string }> {
  if (!Number.isInteger(input.amountCents) || input.amountCents === 0) return { ok: false, error: "Enter an amount to add or take off." };
  if (!input.reason.trim()) return { ok: false, error: "A reason is required." };
  return db().transaction(async (tx) => {
    const [card] = await tx.select().from(schema.giftCards).where(eq(schema.giftCards.id, input.giftCardId)).for("update");
    if (!card) return { ok: false as const, error: "Gift card not found." };
    if (card.status !== "active") return { ok: false as const, error: "Only an active gift card can be adjusted." };
    const balanceAfter = card.balanceCents + input.amountCents;
    if (balanceAfter < 0) return { ok: false as const, error: "That would take the balance below zero." };
    await tx.update(schema.giftCards).set({ balanceCents: balanceAfter, updatedAt: new Date() }).where(eq(schema.giftCards.id, card.id));
    await tx.insert(schema.giftCardEntries).values({
      id: newId("gce"),
      giftCardId: card.id,
      kind: "adjust",
      amountCents: input.amountCents,
      balanceAfterCents: balanceAfter,
      staffId: input.staffId,
      note: input.reason.trim(),
    });
    await audit(tx, {
      actorType: "staff",
      actorId: input.staffId,
      action: "gift_card.adjusted",
      entityType: "gift_card",
      entityId: card.id,
      before: { balanceCents: card.balanceCents },
      after: { balanceCents: balanceAfter },
      reason: input.reason.trim(),
    });
    return { ok: true as const, balanceCents: balanceAfter };
  });
}

/**
 * Cancels a card: what is left on it is written off and the code stops
 * working. For a card bought with a stolen credit card, or one replaced by a
 * new code. Money already spent from it stays spent.
 */
export async function voidGiftCard(input: {
  giftCardId: string;
  reason: string;
  staffId: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!input.reason.trim()) return { ok: false, error: "A reason is required." };
  return db().transaction(async (tx) => {
    const [card] = await tx.select().from(schema.giftCards).where(eq(schema.giftCards.id, input.giftCardId)).for("update");
    if (!card) return { ok: false as const, error: "Gift card not found." };
    if (card.status === "void") return { ok: false as const, error: "This gift card is already void." };
    const now = new Date();
    if (card.balanceCents > 0) {
      await tx.insert(schema.giftCardEntries).values({
        id: newId("gce"),
        giftCardId: card.id,
        kind: "void",
        amountCents: -card.balanceCents,
        balanceAfterCents: 0,
        staffId: input.staffId,
        note: input.reason.trim(),
      });
    }
    await tx
      .update(schema.giftCards)
      .set({ status: "void", balanceCents: 0, voidedAt: now, voidReason: input.reason.trim(), voidedByStaffId: input.staffId, updatedAt: now })
      .where(eq(schema.giftCards.id, card.id));
    await audit(tx, {
      actorType: "staff",
      actorId: input.staffId,
      action: "gift_card.voided",
      entityType: "gift_card",
      entityId: card.id,
      before: { status: card.status, balanceCents: card.balanceCents },
      after: { status: "void" },
      reason: input.reason.trim(),
    });
    return { ok: true as const };
  });
}

/** Newest first, for the card's page. */
export async function giftCardHistory(giftCardId: string) {
  return db()
    .select({ entry: schema.giftCardEntries, invoiceNumber: schema.invoices.number, staffName: schema.staffUsers.name })
    .from(schema.giftCardEntries)
    .leftJoin(schema.invoices, eq(schema.invoices.id, schema.giftCardEntries.invoiceId))
    .leftJoin(schema.staffUsers, eq(schema.staffUsers.id, schema.giftCardEntries.staffId))
    .where(eq(schema.giftCardEntries.giftCardId, giftCardId))
    .orderBy(desc(schema.giftCardEntries.createdAt), desc(schema.giftCardEntries.id));
}
