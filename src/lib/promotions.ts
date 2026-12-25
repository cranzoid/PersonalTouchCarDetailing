import { and, eq, gt, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { schema, type Db } from "@/db";
import { percentCents } from "@/lib/money";
import { localDateISO } from "@/lib/tz";
import type { BusinessSettings, Promotion } from "@/lib/settings";

/**
 * Ad-driven promotion ("10% off your first detail").
 *
 * Everything here except the eligibility query is pure, so the money rules are
 * unit-testable without a database. The browser only ever supplies a *claimed
 * code*; the percentage, the label, the eligible services and the resulting
 * cents are always resolved server-side from settings.
 */

export type ResolvedPromotion = {
  code: string;
  label: string;
  percentOffBp: number;
  firstTimeOnly: boolean;
  eligibleServiceIds: string[];
};

/**
 * The 2026 holiday gift to people already on our books: 20% off the CURRENT
 * price of a Crystal or Pro ceramic coating, booked by January 31.
 *
 * It lives here rather than in `settings.promotion` because that is a single
 * slot and the first-detail ad offer is using it. The code goes out by email
 * and can be typed into the booking page, but it is never put in front of
 * other visitors: `activePromotion` does not return it, only a visitor who
 * already holds the code gets it back from `resolveActivePromotion`.
 *
 * It ends by itself after `expiresOn`. To end it sooner, set `enabled: false`.
 */
export const WINTER_GIFT_PROMOTION: Promotion = {
  enabled: true,
  code: "WINTERGIFT20",
  label: "Winter Gift - 20% off",
  percentOffBp: 2000,
  expiresOn: "2027-01-31",
  // Thanks existing customers, so having been here before must not disqualify.
  firstTimeOnly: false,
  // Crystal and Pro only. Fixed ids from drizzle/0014, not names or prices.
  eligibleServiceIds: ["svc_ceramiccoatingcrystal", "svc_ceramiccoatingpro"],
};

/** A priced line, narrowed to what the discount rules actually need. */
type DiscountableLine = { serviceId?: string; priceCents: number };

/**
 * The promotion currently on offer, ignoring whether anyone has claimed it.
 *
 * Fails closed on every axis: disabled, zero percent, no eligible services, or
 * expired. An empty eligible list deliberately means "nothing", never
 * "everything".
 *
 * The booking page needs this shape before it knows whether the visitor holds
 * a claim, because the claim may be sitting in localStorage from an earlier
 * landing page rather than in the URL. The code it returns is not a secret —
 * it is in the public ad URL — so eligibility, not obscurity, is what protects
 * the offer.
 */
export function activePromotion(
  settings: Pick<BusinessSettings, "promotion" | "timezone">,
  nowMs: number = Date.now(),
): ResolvedPromotion | null {
  return resolvePromotion(settings.promotion, settings.timezone, nowMs);
}

function resolvePromotion(
  promo: Promotion | undefined,
  timezone: string,
  nowMs: number,
): ResolvedPromotion | null {
  if (!promo?.enabled) return null;
  if (promo.percentOffBp <= 0) return null;
  if (promo.eligibleServiceIds.length === 0) return null;

  // Calendar comparison in the business timezone: "runs through Friday" is a
  // date statement, and both sides are YYYY-MM-DD so string order is date order.
  if (promo.expiresOn && localDateISO(timezone, 0, nowMs) > promo.expiresOn) return null;

  return {
    code: promo.code.trim().toUpperCase(),
    label: promo.label,
    percentOffBp: promo.percentOffBp,
    firstTimeOnly: promo.firstTimeOnly,
    eligibleServiceIds: [...promo.eligibleServiceIds],
  };
}

/**
 * The running offer this claimed code belongs to, if any: the one in settings,
 * or a code we emailed out.
 *
 * `nowMs` is the moment the offer was taken up. Staff revising a booking pass
 * the time it was MADE, so "book by January 31" still holds when a January
 * booking has its vehicle size corrected in February.
 */
export function resolveActivePromotion(
  settings: Pick<BusinessSettings, "promotion" | "timezone">,
  claimedCode: string | undefined | null,
  nowMs: number = Date.now(),
): ResolvedPromotion | null {
  const claim = claimedCode?.trim().toUpperCase();
  if (!claim) return null;
  const running = [
    activePromotion(settings, nowMs),
    resolvePromotion(WINTER_GIFT_PROMOTION, settings.timezone, nowMs),
  ];
  return running.find((promo) => promo?.code === claim) ?? null;
}

/**
 * The portion of the subtotal the offer applies to.
 *
 * Only service lines count. Add-ons are excluded: "10% off your first detail"
 * is the package, not the extras chosen alongside it.
 */
export function eligibleBaseCents(
  lines: readonly DiscountableLine[],
  eligibleServiceIds: readonly string[],
): number {
  const eligible = new Set(eligibleServiceIds);
  return lines.reduce(
    (sum, line) => (line.serviceId && eligible.has(line.serviceId) ? sum + line.priceCents : sum),
    0,
  );
}

/** Discount for an eligible base, clamped to it. Mirrors computeInvoiceTotals. */
export function promotionDiscountCents(eligibleBase: number, percentOffBp: number): number {
  if (eligibleBase <= 0 || percentOffBp <= 0) return 0;
  return Math.min(Math.max(0, percentCents(eligibleBase, percentOffBp)), eligibleBase);
}

/**
 * Splits a locked discount across the eligible lines so the parts sum to it
 * exactly (largest-remainder apportionment).
 *
 * This exists so a percentage *deposit* can be charged on the discounted line
 * price without the deposit basis and the appointment total disagreeing by a
 * cent. The discount itself is always the single figure `discountCents` — this
 * only decides how it is attributed for deposit purposes.
 *
 * Ties go to the earlier line, so the split is deterministic for a given cart.
 */
export function allocateDiscount(
  lines: readonly DiscountableLine[],
  eligibleServiceIds: readonly string[],
  discountCents: number,
): number[] {
  const alloc = new Array(lines.length).fill(0);
  if (discountCents <= 0) return alloc;

  const eligible = new Set(eligibleServiceIds);
  const idx = lines
    .map((line, i) => ({ i, price: line.priceCents }))
    .filter(({ i, price }) => price > 0 && lines[i].serviceId && eligible.has(lines[i].serviceId!));
  const base = idx.reduce((sum, { price }) => sum + price, 0);
  if (base <= 0) return alloc;

  const capped = Math.min(discountCents, base);
  const remainders: { i: number; rem: number }[] = [];
  let assigned = 0;
  for (const { i, price } of idx) {
    const exact = (capped * price) / base;
    const floor = Math.floor(exact);
    alloc[i] = floor;
    assigned += floor;
    remainders.push({ i, rem: exact - floor });
  }

  // Hand out the rounding remainder, largest fractional part first.
  remainders.sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (let n = capped - assigned, k = 0; n > 0 && k < remainders.length; n--, k++) {
    alloc[remainders[k].i] += 1;
  }
  return alloc;
}

/**
 * True when this contact has never had a detail fulfilled with us and does not
 * already hold an unfulfilled discounted booking.
 *
 * Identity is the contact details, never customers.id: a public booking always
 * inserts a fresh customers row, so the same person is a new row every time.
 * Email is compared case-insensitively and phone by digits only, because the
 * same person types "905-679-0143" once and "(905) 679 0143" the next.
 */
export async function isFirstTimeDetailCustomer(
  runner: Pick<Db, "select">,
  contact: { email?: string | null; phone?: string | null },
  eligibleServiceIds: readonly string[],
): Promise<boolean> {
  const contactMatch = contactMatchClause(contact);
  // No way to identify them — treat as first-time; the booking itself requires
  // one of the two, so this only guards odd staff-side callers.
  if (!contactMatch) return true;

  // (a) A previous appointment for an eligible service that actually happened.
  // Jobs are the operational truth, but completedAt is checked too: job rows
  // predating the three-stage pipeline hold retired statuses and would
  // otherwise read as unfinished.
  if (eligibleServiceIds.length > 0) {
    const fulfilled = await runner
      .select({ id: schema.appointments.id })
      .from(schema.appointments)
      .innerJoin(schema.customers, eq(schema.appointments.customerId, schema.customers.id))
      .innerJoin(
        schema.appointmentServices,
        eq(schema.appointmentServices.appointmentId, schema.appointments.id),
      )
      .leftJoin(schema.jobs, eq(schema.jobs.appointmentId, schema.appointments.id))
      .where(
        and(
          isNull(schema.customers.anonymizedAt),
          contactMatch,
          inArray(schema.appointmentServices.serviceId, [...eligibleServiceIds]),
          or(
            inArray(schema.jobs.status, ["ready_for_pickup", "completed"]),
            sql`${schema.jobs.completedAt} is not null`,
            eq(schema.appointments.status, "completed"),
          ),
        ),
      )
      .limit(1);
    if (fulfilled.length > 0) return false;
  }

  // (b) They already hold a discounted booking that has not been fulfilled.
  // Without this a first-time customer could take the offer three times in one
  // sitting, since none of those bookings has happened yet.
  const outstanding = await runner
    .select({ id: schema.appointments.id })
    .from(schema.appointments)
    .innerJoin(schema.customers, eq(schema.appointments.customerId, schema.customers.id))
    .where(
      and(
        isNull(schema.customers.anonymizedAt),
        contactMatch,
        gt(schema.appointments.discountCents, 0),
        notInArray(schema.appointments.status, ["cancelled", "no_show"]),
      ),
    )
    .limit(1);
  return outstanding.length === 0;
}

/**
 * Matches a customer row by contact details rather than by id.
 *
 * A public booking always inserts a FRESH customers row (DECISIONS.md #14
 * refuses to look a stranger up by phone), so the same person is a different
 * row every visit and the contact details are the only identity available.
 * Email is compared case-insensitively and phone by digits only, because the
 * same person types "905-679-0143" once and "(905) 679 0143" the next.
 */
function contactMatchClause(contact: { email?: string | null; phone?: string | null }) {
  const email = contact.email?.trim().toLowerCase() || undefined;
  const phone = contact.phone?.replace(/\D/g, "") || undefined;
  if (!email && !phone) return undefined;
  return or(
    email ? sql`lower(${schema.customers.email}) = ${email}` : undefined,
    phone ? sql`regexp_replace(coalesce(${schema.customers.phone}, ''), '\\D', '', 'g') = ${phone}` : undefined,
  );
}

/**
 * True when this contact has never bought ANYTHING from us.
 *
 * Stricter than isFirstTimeDetailCustomer, and deliberately so. That one asks
 * "have you had one of these packages before", which is the right question for
 * an offer on a specific package. The new-customer wash offer says *new
 * customer*: somebody who had a $200 detail last year is not new, whatever they
 * have or have not had washed.
 *
 * Same two limbs as its sibling, so the two offers agree about what "already a
 * customer" means: a visit that actually happened, or a discounted booking
 * still outstanding.
 */
export async function isNewCustomer(
  runner: Pick<Db, "select">,
  contact: { email?: string | null; phone?: string | null },
): Promise<boolean> {
  const contactMatch = contactMatchClause(contact);
  if (!contactMatch) return true;

  const fulfilled = await runner
    .select({ id: schema.appointments.id })
    .from(schema.appointments)
    .innerJoin(schema.customers, eq(schema.appointments.customerId, schema.customers.id))
    .leftJoin(schema.jobs, eq(schema.jobs.appointmentId, schema.appointments.id))
    .where(
      and(
        isNull(schema.customers.anonymizedAt),
        contactMatch,
        or(
          inArray(schema.jobs.status, ["ready_for_pickup", "completed"]),
          sql`${schema.jobs.completedAt} is not null`,
          eq(schema.appointments.status, "completed"),
        ),
      ),
    )
    .limit(1);
  if (fulfilled.length > 0) return false;

  const outstanding = await runner
    .select({ id: schema.appointments.id })
    .from(schema.appointments)
    .innerJoin(schema.customers, eq(schema.appointments.customerId, schema.customers.id))
    .where(
      and(
        isNull(schema.customers.anonymizedAt),
        contactMatch,
        gt(schema.appointments.discountCents, 0),
        notInArray(schema.appointments.status, ["cancelled", "no_show"]),
      ),
    )
    .limit(1);
  return outstanding.length === 0;
}
