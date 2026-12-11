import Link from "next/link";
import { and, desc, eq, gt, ilike, isNull, lte, or, type SQL } from "drizzle-orm";
import { StatusBadge } from "@/components/admin";
import { db, schema } from "@/db";
import { requirePageStaff } from "@/lib/auth/page";
import { roleHas } from "@/lib/auth/permissions";
import { maskGiftCardCode, normalizeGiftCardCode } from "@/lib/gift-cards/codes";
import { giftCardSettings } from "@/lib/gift-cards/config";
import { giftCardTotals } from "@/lib/gift-cards/totals";
import { MAX_DELIVERY_ATTEMPTS } from "@/lib/gift-cards/notify";
import { formatCents } from "@/lib/money";
import { getReportWindow } from "@/lib/reporting";
import { getSettings } from "@/lib/settings";
import { formatInZone } from "@/lib/tz";

export const dynamic = "force-dynamic";

const FILTERS = ["active", "used", "scheduled", "unpaid", "void", "all"] as const;
type Filter = (typeof FILTERS)[number];
const FILTER_LABELS: Record<Filter, string> = {
  active: "With a balance",
  used: "Used up",
  scheduled: "Waiting to send",
  unpaid: "Unpaid attempts",
  void: "Void",
  all: "All",
};

/**
 * Admin → Gift cards. Anyone who takes payments can find a card here (a
 * customer at the counter who lost the email); the full code, resending and
 * corrections are owner/manager only, on the card's own page.
 */
export default async function GiftCardsPage({ searchParams }: { searchParams: Promise<{ filter?: string; q?: string }> }) {
  const staff = await requirePageStaff("record_payments");
  const query = await searchParams;
  const filter: Filter = FILTERS.includes(query.filter as Filter) ? (query.filter as Filter) : "active";
  const q = (query.q ?? "").trim().slice(0, 100);
  const settings = await getSettings();
  const config = giftCardSettings(settings);
  const canManage = roleHas(staff.role, "manage_gift_cards");
  const day = (d: Date) => formatInZone(d, settings.timezone, { month: "short", day: "numeric", year: "numeric" });
  const money = (cents: number) => formatCents(cents, settings.currency);

  const [last30, failedDeliveries] = await Promise.all([
    giftCardTotals(getReportWindow(30, settings.timezone)),
    db()
      .select({ id: schema.giftCards.id })
      .from(schema.giftCards)
      .where(
        and(
          eq(schema.giftCards.status, "active"),
          isNull(schema.giftCards.deliveredAt),
          lte(schema.giftCards.deliverAt, new Date()),
        ),
      ),
  ]);

  const conditions: SQL[] = [];
  if (filter === "active") conditions.push(eq(schema.giftCards.status, "active"), gt(schema.giftCards.balanceCents, 0));
  if (filter === "used") conditions.push(eq(schema.giftCards.status, "active"), eq(schema.giftCards.balanceCents, 0));
  if (filter === "scheduled") conditions.push(eq(schema.giftCards.status, "active"), isNull(schema.giftCards.deliveredAt));
  if (filter === "unpaid") conditions.push(eq(schema.giftCards.status, "pending_payment"));
  if (filter === "void") conditions.push(eq(schema.giftCards.status, "void"));
  if (q) {
    const code = normalizeGiftCardCode(q);
    const like = `%${q.replace(/[%_\\]/g, "")}%`;
    const tail = q.toUpperCase().replace(/[^0-9A-Z]/g, "");
    const match = or(
      ilike(schema.giftCards.purchaserName, like),
      ilike(schema.giftCards.purchaserEmail, like),
      ilike(schema.giftCards.recipientName, like),
      ilike(schema.giftCards.recipientEmail, like),
      ...(code ? [eq(schema.giftCards.code, code)] : []),
      ...(tail.length === 4 ? [ilike(schema.giftCards.code, `%${tail}`)] : []),
    );
    if (match) conditions.push(match);
  }
  const cards = await db()
    .select()
    .from(schema.giftCards)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(schema.giftCards.createdAt))
    .limit(300);

  const pill = (active: boolean) =>
    `rounded-full border px-3 py-1.5 text-xs font-medium ${active ? "border-accent-400 bg-accent-400 text-ink-950" : "border-ink-700 text-ink-300 hover:border-ink-500"}`;

  return (
    <div className="max-w-6xl">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white">Gift cards</h1>
          <p className="mt-1 text-sm text-ink-400">
            Digital gift cards sold on the website.{" "}
            {config.salesOpen ? (
              <a href="/gift-cards" target="_blank" rel="noopener noreferrer" className="text-accent-300 hover:underline">On sale at /gift-cards</a>
            ) : (
              <span className="text-amber-300">Online sales are switched off.</span>
            )}
          </p>
        </div>
        {canManage && (
          <Link href="/admin/gift-cards/settings" className="text-sm text-accent-300 hover:underline">Settings →</Link>
        )}
      </div>

      <div className="mt-6 grid gap-4 sm:grid-cols-4">
        <Metric label="Outstanding balance" value={money(last30.outstandingCents)} hint={`${last30.activeCount} card${last30.activeCount === 1 ? "" : "s"} — services still owed`} />
        <Metric label="Sold, last 30 days" value={money(last30.soldCents)} hint={`${last30.soldCount} card${last30.soldCount === 1 ? "" : "s"}`} />
        <Metric label="Spent, last 30 days" value={money(last30.redeemedCents)} hint="Paid toward invoices" />
        <Metric
          label="Waiting to send"
          value={String(failedDeliveries.length)}
          hint="Due but not emailed yet"
          tone={failedDeliveries.length > 0 ? "warn" : undefined}
        />
      </div>
      {failedDeliveries.length > 0 && (
        <p className="mt-4 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-300">
          {failedDeliveries.length} paid gift card{failedDeliveries.length === 1 ? " is" : "s are"} due but not emailed yet. The hourly
          job retries up to {MAX_DELIVERY_ATTEMPTS} times; open the card and use Resend if it keeps failing.
        </p>
      )}

      <form className="mt-6 flex flex-wrap gap-2" action="/admin/gift-cards">
        <input type="hidden" name="filter" value={filter} />
        <input
          name="q"
          defaultValue={q}
          placeholder="Name, email, full code or last 4"
          className="min-w-[18rem] rounded-lg border border-ink-600 bg-ink-950 px-3 py-2 text-sm text-white"
        />
        <button className="rounded-lg border border-ink-600 px-4 py-2 text-sm font-medium text-ink-200 hover:bg-ink-800">Search</button>
      </form>

      <div className="mt-4 flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <Link key={f} href={`/admin/gift-cards?filter=${f}${q ? `&q=${encodeURIComponent(q)}` : ""}`} className={pill(filter === f)}>
            {FILTER_LABELS[f]}
          </Link>
        ))}
      </div>

      <div className="mt-4 overflow-x-auto rounded-xl border border-ink-800">
        <table className="w-full text-left text-sm">
          <thead className="bg-ink-900 text-ink-400">
            <tr>
              <th className="px-4 py-3">Card</th>
              <th className="px-4 py-3">For</th>
              <th className="px-4 py-3">Bought by</th>
              <th className="px-4 py-3">Value</th>
              <th className="px-4 py-3">Balance</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3">Bought</th>
            </tr>
          </thead>
          <tbody>
            {cards.length === 0 && (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-ink-500">No gift cards here.</td>
              </tr>
            )}
            {cards.map((card) => (
              <tr key={card.id} className="border-t border-ink-800">
                <td className="px-4 py-3">
                  <Link href={`/admin/gift-cards/${card.id}`} className="font-mono font-medium text-accent-300 hover:underline">
                    {maskGiftCardCode(card.code)}
                  </Link>
                </td>
                <td className="px-4 py-3 text-ink-200">
                  {card.recipientName}
                  <span className="block text-xs text-ink-500">{card.recipientEmail ?? "Given in person"}</span>
                </td>
                <td className="px-4 py-3 text-ink-300">
                  {card.purchaserName}
                  <span className="block text-xs text-ink-500">{card.purchaserEmail}</span>
                </td>
                <td className="px-4 py-3 text-ink-200">{money(card.initialCents)}</td>
                <td className="px-4 py-3 font-medium text-white">{money(card.balanceCents)}</td>
                <td className="px-4 py-3">
                  <StatusBadge status={card.status === "pending_payment" ? "pending" : card.status} />
                  {card.status === "active" && !card.deliveredAt && (
                    <span className="mt-1 block text-xs text-ink-500">
                      {card.deliverAt.getTime() > Date.now() ? `Sends ${day(card.deliverAt)}` : "Not sent yet"}
                    </span>
                  )}
                </td>
                <td className="px-4 py-3 text-ink-400">{day(card.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Metric({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: "warn" }) {
  return (
    <div className={`rounded-xl border p-4 ${tone === "warn" ? "border-amber-500/40" : "border-ink-800"}`}>
      <p className="text-xs uppercase tracking-wider text-ink-500">{label}</p>
      <p className={`mt-1 text-lg font-semibold ${tone === "warn" ? "text-amber-300" : "text-white"}`}>{value}</p>
      {hint && <p className="mt-0.5 text-xs text-ink-500">{hint}</p>}
    </div>
  );
}
