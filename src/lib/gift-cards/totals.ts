import { and, eq, inArray, sql } from "drizzle-orm";
import { db, schema } from "@/db";

/**
 * Gift card figures for the reports. Kept apart from net sales on purpose:
 * money paid for a card is held for the holder (a liability), and becomes a
 * sale — with its tax — on the invoice it is spent against (DECISIONS #60).
 */
export type GiftCardTotals = {
  /** Money paid for cards in the window (not sales: held for the holder). */
  soldCents: number;
  soldCount: number;
  /** Spent from cards on invoices in the window, net of refunds back onto them. */
  redeemedCents: number;
  /** What is still on every active card right now: services owed. */
  outstandingCents: number;
  activeCount: number;
};

export async function giftCardTotals(window: { start: Date; end: Date }): Promise<GiftCardTotals> {
  const [sold] = await db()
    .select({
      cents: sql<number>`coalesce(sum(${schema.giftCardEntries.amountCents}), 0)`,
      n: sql<number>`count(*)`,
    })
    .from(schema.giftCardEntries)
    .where(
      and(
        eq(schema.giftCardEntries.kind, "issue"),
        sql`${schema.giftCardEntries.createdAt} >= ${window.start} and ${schema.giftCardEntries.createdAt} < ${window.end}`,
      ),
    );
  const [redeemed] = await db()
    .select({ cents: sql<number>`coalesce(sum(-${schema.giftCardEntries.amountCents}), 0)` })
    .from(schema.giftCardEntries)
    .where(
      and(
        inArray(schema.giftCardEntries.kind, ["redeem", "refund"]),
        sql`${schema.giftCardEntries.createdAt} >= ${window.start} and ${schema.giftCardEntries.createdAt} < ${window.end}`,
      ),
    );
  const [outstanding] = await db()
    .select({
      cents: sql<number>`coalesce(sum(${schema.giftCards.balanceCents}), 0)`,
      n: sql<number>`count(*)`,
    })
    .from(schema.giftCards)
    .where(eq(schema.giftCards.status, "active"));
  return {
    soldCents: Number(sold?.cents ?? 0),
    soldCount: Number(sold?.n ?? 0),
    redeemedCents: Number(redeemed?.cents ?? 0),
    outstandingCents: Number(outstanding?.cents ?? 0),
    activeCount: Number(outstanding?.n ?? 0),
  };
}
