import Link from "next/link";
import { notFound } from "next/navigation";
import { eq } from "drizzle-orm";
import { StatusBadge } from "@/components/admin";
import { db, schema } from "@/db";
import { requirePageStaff } from "@/lib/auth/page";
import { roleHas } from "@/lib/auth/permissions";
import { maskGiftCardCode } from "@/lib/gift-cards/codes";
import { giftCardHistory } from "@/lib/gift-cards/ledger";
import { formatCents } from "@/lib/money";
import { getSettings } from "@/lib/settings";
import { formatInZone } from "@/lib/tz";
import { GiftCardControls } from "./controls";

export const dynamic = "force-dynamic";

const ENTRY_LABELS: Record<string, string> = {
  issue: "Bought online",
  redeem: "Spent",
  refund: "Refunded back onto the card",
  adjust: "Adjusted by staff",
  void: "Voided",
};

export default async function GiftCardPage({ params }: { params: Promise<{ id: string }> }) {
  const staff = await requirePageStaff("record_payments");
  const { id } = await params;
  const [card] = await db().select().from(schema.giftCards).where(eq(schema.giftCards.id, id)).limit(1);
  if (!card) notFound();
  const settings = await getSettings();
  const canManage = roleHas(staff.role, "manage_gift_cards");
  const history = await giftCardHistory(card.id);
  const [checkout] = card.checkoutId
    ? await db().select().from(schema.paymentCheckouts).where(eq(schema.paymentCheckouts.id, card.checkoutId)).limit(1)
    : [];
  const money = (cents: number) => formatCents(cents, settings.currency);
  const when = (d: Date) =>
    formatInZone(d, settings.timezone, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

  return (
    <div className="max-w-4xl">
      <Link href="/admin/gift-cards" className="text-sm text-accent-300 hover:underline">← Gift cards</Link>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="font-mono text-xs text-ink-500">{card.id}</p>
          <h1 className="text-2xl font-bold text-white">
            {money(card.initialCents)} gift card <span className="font-mono text-lg text-ink-400">{maskGiftCardCode(card.code)}</span>
          </h1>
        </div>
        <StatusBadge status={card.status === "pending_payment" ? "pending" : card.status} />
      </div>

      <div className="mt-6 grid gap-6 sm:grid-cols-3">
        <section className="rounded-xl border border-ink-800 p-5 text-sm">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-400">Balance</h2>
          <p className="mt-2 text-3xl font-bold text-white">{money(card.balanceCents)}</p>
          <p className="mt-1 text-ink-500">of {money(card.initialCents)}</p>
        </section>
        <section className="rounded-xl border border-ink-800 p-5 text-sm text-ink-300">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-400">For</h2>
          <p className="mt-2 font-medium text-white">{card.recipientName}</p>
          <p>{card.recipientEmail ?? "Given in person — emailed to the buyer"}</p>
          <p className="mt-2 text-xs text-ink-500">
            {card.status !== "active"
              ? card.status === "pending_payment"
                ? "Not paid, so not sent."
                : "Void."
              : card.deliveredAt
                ? `Emailed ${when(card.deliveredAt)}`
                : card.deliverAt.getTime() > Date.now()
                  ? `Will be emailed ${when(card.deliverAt)}`
                  : `Due ${when(card.deliverAt)} — not sent yet (${card.deliveryAttempts} attempt${card.deliveryAttempts === 1 ? "" : "s"})`}
          </p>
        </section>
        <section className="rounded-xl border border-ink-800 p-5 text-sm text-ink-300">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-400">Bought by</h2>
          <p className="mt-2 font-medium text-white">
            <Link href={`/admin/customers/${card.purchaserCustomerId}`} className="hover:text-accent-300">{card.purchaserName}</Link>
          </p>
          <p>{card.purchaserEmail}</p>
          <p className="mt-2 text-xs text-ink-500">
            {when(card.createdAt)}
            {checkout?.reference ? ` · Helcim ref. ${checkout.reference}` : ""}
            {checkout?.cardLabel ? ` · ${checkout.cardLabel}` : ""}
          </p>
        </section>
      </div>

      {card.message && (
        <section className="mt-6 rounded-xl border border-ink-800 p-5 text-sm">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-400">Message</h2>
          <p className="mt-2 whitespace-pre-wrap italic text-ink-300">{card.message}</p>
        </section>
      )}
      {card.status === "void" && card.voidReason && (
        <section className="mt-6 rounded-xl border border-ink-800 p-5 text-sm text-amber-300">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-400">Void reason</h2>
          <p className="mt-2 whitespace-pre-wrap">{card.voidReason}</p>
        </section>
      )}

      <section className="mt-6 overflow-x-auto rounded-xl border border-ink-800">
        <table className="w-full text-left text-sm">
          <thead className="bg-ink-900 text-ink-400">
            <tr>
              <th className="px-4 py-3">When</th>
              <th className="px-4 py-3">What</th>
              <th className="px-4 py-3">Amount</th>
              <th className="px-4 py-3">Balance after</th>
            </tr>
          </thead>
          <tbody>
            {history.length === 0 && (
              <tr>
                <td colSpan={4} className="px-4 py-6 text-center text-ink-500">Nothing yet — the card holds money once it is paid for.</td>
              </tr>
            )}
            {history.map(({ entry, invoiceNumber, staffName }) => (
              <tr key={entry.id} className="border-t border-ink-800">
                <td className="px-4 py-3 text-ink-400">{when(entry.createdAt)}</td>
                <td className="px-4 py-3 text-ink-200">
                  {ENTRY_LABELS[entry.kind] ?? entry.kind}
                  {entry.invoiceId && invoiceNumber && (
                    <>
                      {" "}
                      <Link href={`/admin/invoices/${entry.invoiceId}`} className="text-accent-300 hover:underline">INV-{invoiceNumber}</Link>
                    </>
                  )}
                  {(staffName || entry.note) && (
                    <span className="block text-xs text-ink-500">{[staffName, entry.note].filter(Boolean).join(" · ")}</span>
                  )}
                </td>
                <td className={`px-4 py-3 ${entry.amountCents < 0 ? "text-ink-300" : "text-emerald-300"}`}>
                  {entry.amountCents < 0 ? "−" : "+"}
                  {money(Math.abs(entry.amountCents))}
                </td>
                <td className="px-4 py-3 text-white">{money(entry.balanceAfterCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {canManage ? (
        <GiftCardControls
          giftCardId={card.id}
          status={card.status}
          balanceCents={card.balanceCents}
          currency={settings.currency}
          sendTo={card.recipientEmail ?? card.purchaserEmail}
        />
      ) : (
        <p className="mt-6 text-sm text-ink-500">An owner or manager can resend, adjust or void this card.</p>
      )}
    </div>
  );
}
