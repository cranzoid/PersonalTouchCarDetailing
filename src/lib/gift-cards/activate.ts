import { and, eq } from "drizzle-orm";
import { schema, type Db } from "@/db";
import { audit } from "@/lib/audit";
import { newId } from "@/lib/id";

type Tx = Pick<Db, "select" | "update" | "insert">;

/**
 * Puts the money on a gift card once the checkout that bought it is paid.
 * Called from `finalizeCheckout`, inside its transaction, whichever of the
 * browser, the webhook or the hourly reconciliation confirmed the payment.
 *
 * Idempotent: the issue entry is written once. A card a member of staff voided
 * while it was still unpaid is activated anyway if the money arrives — money is
 * never turned away (DECISIONS #44) — and the audit entry says so.
 *
 * Kept apart from ./ledger so the checkout engine can import it without
 * importing the redemption code, which itself imports the checkout engine.
 */
export async function activateGiftCard(tx: Tx, giftCardId: string, checkoutId: string, now = new Date()): Promise<void> {
  const [card] = await tx.select().from(schema.giftCards).where(eq(schema.giftCards.id, giftCardId)).for("update");
  if (!card) return;
  const [issued] = await tx
    .select({ id: schema.giftCardEntries.id })
    .from(schema.giftCardEntries)
    .where(and(eq(schema.giftCardEntries.giftCardId, card.id), eq(schema.giftCardEntries.kind, "issue")))
    .limit(1);
  if (issued) return;

  await tx
    .update(schema.giftCards)
    .set({
      status: "active",
      balanceCents: card.initialCents,
      activatedAt: now,
      checkoutId,
      voidedAt: null,
      voidReason: null,
      voidedByStaffId: null,
      updatedAt: now,
    })
    .where(eq(schema.giftCards.id, card.id));
  await tx.insert(schema.giftCardEntries).values({
    id: newId("gce"),
    giftCardId: card.id,
    kind: "issue",
    amountCents: card.initialCents,
    balanceAfterCents: card.initialCents,
    note: "Paid online",
  });
  await audit(tx, {
    actorType: "system",
    action: "gift_card.activated",
    entityType: "gift_card",
    entityId: card.id,
    after: {
      amountCents: card.initialCents,
      checkoutId,
      ...(card.status === "void" ? { reactivatedAfterVoid: true, voidReason: card.voidReason } : {}),
    },
  });
}
