import {
  and,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
} from "drizzle-orm";
import { db, schema } from "@/db";
import type { Attribution } from "@/db/schema";
import { getSettings } from "@/lib/settings";
import { zonedToUtc } from "@/lib/tz";
import { giftCardTotals, type GiftCardTotals } from "@/lib/gift-cards/totals";

export const REPORT_DAY_OPTIONS = [7, 30, 90, 365] as const;

/** A preset rolling window ending today, or any two picked calendar days. */
export type ReportRange = { days: number } | { from: string; to: string };

export type ReportWindow = {
  days: number;
  start: Date;
  end: Date;
  /** First and last business-local day covered, inclusive (YYYY-MM-DD). */
  from: string;
  to: string;
  /** True when the dates were picked rather than taken from a preset. */
  custom: boolean;
};

type PaymentLike = {
  kind: string;
  amountCents: number;
  status: string;
  /**
   * When given, "gift_card" rows are skipped: spending a gift card moves no
   * money — it was received when the card was bought (DECISIONS #60) — so
   * counting it again would report the same dollars twice.
   */
  provider?: string;
};

/** Spending a gift card, or crediting one back: not money in or out. */
function movesNoMoney(row: { provider?: string }): boolean {
  return row.provider === "gift_card";
}

export type RevenueSummary = {
  grossCents: number;
  refundCents: number;
  netCents: number;
  paymentCount: number;
  refundCount: number;
};

export type SourceRevenue = RevenueSummary & { source: string };

export type FunnelStage = {
  key: "leads" | "customers" | "booked" | "completed";
  label: string;
  count: number;
  stepRate: number | null;
  overallRate: number | null;
};

export type LeadFunnel = {
  stages: FunnelStage[];
  quoteLeadCount: number;
  estimatedLeadCount: number;
  leadToBookingRate: number | null;
  leadToCompletionRate: number | null;
};

export type ResourceUtilization = {
  resourceId: string;
  name: string;
  type: string;
  bookedMinutes: number;
  availableMinutes: number;
  utilizationRate: number | null;
};

export type UtilizationSummary = {
  resources: ResourceUtilization[];
  bookedMinutes: number;
  availableMinutes: number;
  utilizationRate: number | null;
  unassignedBookedMinutes: number;
};

export type TaxSummary = {
  /** Invoices issued in the window (drafts and cancellations excluded). */
  invoiceCount: number;
  /** Sum of (subtotal - discount) on invoices that charged tax. */
  taxableBaseCents: number;
  taxCollectedCents: number;
  exemptInvoiceCount: number;
  /** Sum of (subtotal - discount) on invoices that charged no tax. */
  exemptBaseCents: number;
  /** Why tax was not charged, most valuable first. */
  exemptReasons: { reason: string; count: number; baseCents: number }[];
  /**
   * Gratuities invoiced in the window. Reported beside the tax figures but part
   * of NEITHER base above: a tip is not consideration for a taxable supply, so
   * it belongs in no HST line. It is here so the cash-basis revenue total can be
   * reconciled against the accrual ones — without it, tips look like an
   * unexplained gap between money received and sales recorded.
   */
  tipsCents: number;
  /** Issued invoices in the window that carried a tip. */
  tippedInvoiceCount: number;
};

export type PaymentMethodTotal = {
  provider: string;
  grossCents: number;
  refundCents: number;
  netCents: number;
  count: number;
};

export type ReportingSnapshot = {
  window: ReportWindow;
  timezone: string;
  currency: string;
  revenue: RevenueSummary;
  funnel: LeadFunnel;
  utilization: UtilizationSummary;
  sourceRevenue: SourceRevenue[];
  tax: TaxSummary;
  discounts: DiscountSummary;
  paymentMethods: PaymentMethodTotal[];
  /** Sold and spent in the window; outstanding as of now. Not sales — see giftCardTotals. */
  giftCards: GiftCardTotals;
};

export type DiscountSummary = {
  /** Issued invoices that carried a discount. */
  invoiceCount: number;
  /** Total given away. */
  discountCents: number;
  /** Discount as a share of gross subtotal; null when nothing was issued. */
  discountRate: number | null;
};

/** Statuses that mean an invoice was actually issued to a customer. */
const ISSUED_INVOICE_STATUSES = new Set(["sent", "partially_paid", "paid", "overdue", "refunded"]);

type TaxInvoiceLike = {
  status: string;
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  taxExempt: boolean;
  taxExemptReason: string | null;
  tipCents: number;
};

/**
 * What promotions and manual discounts cost over the window.
 *
 * Accrual, matching summarizeTax: a discount is a price reduction recorded
 * when the invoice is issued, not a cash event, so it does not belong beside
 * the cash-basis summarizeRevenue().
 */
export function summarizeDiscounts(rows: readonly TaxInvoiceLike[]): DiscountSummary {
  const issued = rows.filter((row) => ISSUED_INVOICE_STATUSES.has(row.status));
  const discountCents = issued.reduce((sum, row) => sum + row.discountCents, 0);
  const grossCents = issued.reduce((sum, row) => sum + row.subtotalCents, 0);
  return {
    invoiceCount: issued.filter((row) => row.discountCents > 0).length,
    discountCents,
    discountRate: grossCents > 0 ? discountCents / grossCents : null,
  };
}

/**
 * Accrual-basis tax position: what was charged on invoices issued in the
 * window, which is what an HST return is built from. Deliberately different
 * from summarizeRevenue(), which is cash-basis — an invoice can be issued in
 * one period and paid in another.
 */
export function summarizeTax(rows: readonly TaxInvoiceLike[]): TaxSummary {
  const issued = rows.filter((row) => ISSUED_INVOICE_STATUSES.has(row.status));
  const summary: TaxSummary = {
    invoiceCount: issued.length,
    taxableBaseCents: 0,
    taxCollectedCents: 0,
    exemptInvoiceCount: 0,
    exemptBaseCents: 0,
    exemptReasons: [],
    tipsCents: issued.reduce((sum, row) => sum + (row.tipCents ?? 0), 0),
    tippedInvoiceCount: issued.filter((row) => (row.tipCents ?? 0) > 0).length,
  };
  const reasons = new Map<string, { count: number; baseCents: number }>();

  for (const row of issued) {
    const base = row.subtotalCents - row.discountCents;
    // Treat a zero tax amount as exempt even without the flag, so invoices
    // raised before the flag existed still report correctly.
    if (row.taxExempt || row.taxCents === 0) {
      summary.exemptInvoiceCount += 1;
      summary.exemptBaseCents += base;
      const reason = row.taxExemptReason?.trim() || "No reason recorded";
      const entry = reasons.get(reason) ?? { count: 0, baseCents: 0 };
      reasons.set(reason, { count: entry.count + 1, baseCents: entry.baseCents + base });
    } else {
      summary.taxableBaseCents += base;
      summary.taxCollectedCents += row.taxCents;
    }
  }

  summary.exemptReasons = [...reasons.entries()]
    .map(([reason, entry]) => ({ reason, ...entry }))
    .sort((a, b) => b.baseCents - a.baseCents);
  return summary;
}

type MethodPaymentLike = PaymentLike & { provider: string };

/** Cash-basis split by how the money arrived — cash vs card vs cheque. */
export function summarizePaymentMethods(rows: readonly MethodPaymentLike[]): PaymentMethodTotal[] {
  const byProvider = new Map<string, PaymentMethodTotal>();
  for (const row of rows) {
    if (row.status !== "succeeded" || movesNoMoney(row)) continue;
    const entry = byProvider.get(row.provider) ?? {
      provider: row.provider,
      grossCents: 0,
      refundCents: 0,
      netCents: 0,
      count: 0,
    };
    if (row.kind === "refund") entry.refundCents += row.amountCents;
    else entry.grossCents += row.amountCents;
    entry.count += 1;
    entry.netCents = entry.grossCents - entry.refundCents;
    byProvider.set(row.provider, entry);
  }
  return [...byProvider.values()].sort((a, b) => b.netCents - a.netCents);
}

const DAY_MS = 86_400_000;
const NON_CAPACITY_STATUSES = new Set(["cancelled", "no_show", "rescheduled"]);

function localDateParts(date: Date, timeZone: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);
  return { year: value("year"), month: value("month"), day: value("day") };
}

function calendarKeyISO(key: number): string {
  return new Date(key).toISOString().slice(0, 10);
}

/** Whole business-local days from startKey through endKey (UTC-midnight calendar keys). */
function windowFromCalendarKeys(
  startKey: number,
  endKey: number,
  timeZone: string,
  custom: boolean,
): ReportWindow {
  const startCalendar = new Date(startKey);
  const endCalendar = new Date(endKey + DAY_MS);
  const start = zonedToUtc(
    timeZone,
    startCalendar.getUTCFullYear(),
    startCalendar.getUTCMonth() + 1,
    startCalendar.getUTCDate(),
    0,
    0,
  );
  const end = zonedToUtc(
    timeZone,
    endCalendar.getUTCFullYear(),
    endCalendar.getUTCMonth() + 1,
    endCalendar.getUTCDate(),
    0,
    0,
  );
  return {
    days: Math.round((endKey - startKey) / DAY_MS) + 1,
    start,
    end,
    from: calendarKeyISO(startKey),
    to: calendarKeyISO(endKey),
    custom,
  };
}

/** A range of whole business-local calendar days, ending after today. */
export function getReportWindow(days: number, timeZone: string, now = new Date()): ReportWindow {
  if (!Number.isInteger(days) || days < 1) throw new Error("Report days must be a positive integer");
  const today = localDateParts(now, timeZone);
  const todayKey = Date.UTC(today.year, today.month - 1, today.day);
  return windowFromCalendarKeys(todayKey - (days - 1) * DAY_MS, todayKey, timeZone, false);
}

/** Calendar key for a real YYYY-MM-DD date in the same span the books accept, else null. */
function parseCalendarDate(value: string | null | undefined): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  if (year < 2000 || year > 2200) return null;
  const key = Date.UTC(year, month - 1, day);
  return calendarKeyISO(key) === value ? key : null;
}

/** From and to are both inclusive business-local days, in either order. */
export function getReportWindowForDates(from: string, to: string, timeZone: string): ReportWindow {
  const fromKey = parseCalendarDate(from);
  const toKey = parseCalendarDate(to);
  if (fromKey === null || toKey === null) throw new Error("Report dates must be YYYY-MM-DD");
  return windowFromCalendarKeys(Math.min(fromKey, toKey), Math.max(fromKey, toKey), timeZone, true);
}

export function resolveReportWindow(range: ReportRange, timeZone: string, now = new Date()): ReportWindow {
  return "days" in range
    ? getReportWindow(range.days, timeZone, now)
    : getReportWindowForDates(range.from, range.to, timeZone);
}

/**
 * Reads the window from a query string. Two valid dates win over a preset, so
 * owners can look at any stretch of history; anything unreadable falls back to
 * the 30-day default rather than erroring.
 */
export function parseReportRange(params: {
  range?: string | null;
  from?: string | null;
  to?: string | null;
}): ReportRange {
  const fromKey = parseCalendarDate(params.from);
  const toKey = parseCalendarDate(params.to);
  if (fromKey !== null && toKey !== null) {
    return {
      from: calendarKeyISO(Math.min(fromKey, toKey)),
      to: calendarKeyISO(Math.max(fromKey, toKey)),
    };
  }
  const days = Number(params.range);
  return (REPORT_DAY_OPTIONS as readonly number[]).includes(days) ? { days } : { days: 30 };
}

/** The query-string form of a window, for links and exports that must keep it. */
export function reportRangeParams(window: ReportWindow): Record<string, string> {
  return window.custom ? { from: window.from, to: window.to } : { range: String(window.days) };
}

/** Cash-basis revenue: succeeded incoming payments/deposits less succeeded refunds. */
export function summarizeRevenue(rows: readonly PaymentLike[]): RevenueSummary {
  let grossCents = 0;
  let refundCents = 0;
  let paymentCount = 0;
  let refundCount = 0;
  for (const row of rows) {
    if (row.status !== "succeeded" || movesNoMoney(row)) continue;
    const amount = Math.max(0, row.amountCents);
    if (row.kind === "refund") {
      refundCents += amount;
      refundCount += 1;
    } else {
      grossCents += amount;
      paymentCount += 1;
    }
  }
  return {
    grossCents,
    refundCents,
    netCents: grossCents - refundCents,
    paymentCount,
    refundCount,
  };
}

function normalizeSource(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return value.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

export function attributionSource(attribution: Attribution | null | undefined): string | null {
  if (!attribution) return null;
  return (
    normalizeSource(attribution.source) ??
    normalizeSource(attribution.manualSource) ??
    normalizeSource(attribution.utm?.utm_source) ??
    normalizeSource(attribution.firstTouch?.utm_source) ??
    normalizeSource(attribution.lastTouch?.utm_source)
  );
}

export function groupRevenueBySource(
  rows: readonly (PaymentLike & { source?: string | null })[],
): SourceRevenue[] {
  const grouped = new Map<string, PaymentLike[]>();
  for (const row of rows) {
    const source = normalizeSource(row.source) ?? "unattributed";
    const current = grouped.get(source) ?? [];
    current.push(row);
    grouped.set(source, current);
  }
  return [...grouped.entries()]
    .map(([source, payments]) => ({ source, ...summarizeRevenue(payments) }))
    .sort((a, b) => b.netCents - a.netCents || a.source.localeCompare(b.source));
}

type SourceContext = {
  appointmentsById: ReadonlyMap<
    string,
    { attribution: Attribution | null; customerId: string }
  >;
  invoicesById: ReadonlyMap<string, { jobId: string | null; customerId: string }>;
  jobsById: ReadonlyMap<string, { appointmentId: string | null; customerId: string }>;
  customersById: ReadonlyMap<string, { sourceLeadId: string | null }>;
  leadsById: ReadonlyMap<string, { attribution: Attribution | null }>;
};

export function resolvePaymentSource(
  payment: { appointmentId: string | null; invoiceId: string | null; customerId: string | null },
  context: SourceContext,
): string {
  const invoice = payment.invoiceId ? context.invoicesById.get(payment.invoiceId) : undefined;
  const job = invoice?.jobId ? context.jobsById.get(invoice.jobId) : undefined;
  const appointmentId = payment.appointmentId ?? job?.appointmentId ?? null;
  const appointment = appointmentId ? context.appointmentsById.get(appointmentId) : undefined;
  const directSource = attributionSource(appointment?.attribution);
  if (directSource) return directSource;

  const customerId =
    payment.customerId ?? appointment?.customerId ?? invoice?.customerId ?? job?.customerId ?? null;
  const customer = customerId ? context.customersById.get(customerId) : undefined;
  const lead = customer?.sourceLeadId ? context.leadsById.get(customer.sourceLeadId) : undefined;
  return attributionSource(lead?.attribution) ?? "unattributed";
}

type FunnelInput = {
  leads: readonly { id: string; status: string; convertedCustomerId: string | null }[];
  quotes: readonly { id: string; leadId: string | null }[];
  estimates: readonly { id: string; quoteRequestId: string | null }[];
  customers: readonly { id: string; sourceLeadId: string | null }[];
  appointments: readonly {
    id: string;
    customerId: string;
    estimateId: string | null;
    status: string;
  }[];
  jobs: readonly { appointmentId: string | null; status: string }[];
};

function rate(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

/**
 * Builds a strict lead cohort funnel. Later stages are unique leads, not raw
 * entity counts, so repeat appointments do not inflate conversion.
 */
export function computeLeadFunnel(input: FunnelInput): LeadFunnel {
  const leadIds = new Set(input.leads.map((lead) => lead.id));
  const leadByQuoteId = new Map<string, string>();
  const quotedLeadIds = new Set<string>();
  for (const quote of input.quotes) {
    if (quote.leadId && leadIds.has(quote.leadId)) {
      leadByQuoteId.set(quote.id, quote.leadId);
      quotedLeadIds.add(quote.leadId);
    }
  }

  const leadByEstimateId = new Map<string, string>();
  const estimatedLeadIds = new Set<string>();
  for (const estimate of input.estimates) {
    const leadId = estimate.quoteRequestId
      ? leadByQuoteId.get(estimate.quoteRequestId)
      : undefined;
    if (leadId) {
      leadByEstimateId.set(estimate.id, leadId);
      estimatedLeadIds.add(leadId);
    }
  }

  const leadByCustomerId = new Map<string, string>();
  const convertedLeadIds = new Set<string>();
  const completedStatusLeadIds = new Set<string>();
  for (const lead of input.leads) {
    if (lead.convertedCustomerId) {
      leadByCustomerId.set(lead.convertedCustomerId, lead.id);
      convertedLeadIds.add(lead.id);
    }
    if (lead.status === "converted") convertedLeadIds.add(lead.id);
    // Completed is set when the work is done without passing through the
    // booking book — a first-wash code redeemed at the counter. It counts at
    // every stage so the funnel never shows more completions than bookings.
    if (lead.status === "completed") {
      convertedLeadIds.add(lead.id);
      completedStatusLeadIds.add(lead.id);
    }
  }
  for (const customer of input.customers) {
    if (customer.sourceLeadId && leadIds.has(customer.sourceLeadId)) {
      leadByCustomerId.set(customer.id, customer.sourceLeadId);
      convertedLeadIds.add(customer.sourceLeadId);
    }
  }

  const leadByAppointmentId = new Map<string, string>();
  const bookedLeadIds = new Set<string>();
  const completedLeadIds = new Set<string>();
  for (const appointment of input.appointments) {
    const leadId =
      (appointment.estimateId ? leadByEstimateId.get(appointment.estimateId) : undefined) ??
      leadByCustomerId.get(appointment.customerId);
    if (!leadId || !leadIds.has(leadId)) continue;
    leadByAppointmentId.set(appointment.id, leadId);
    bookedLeadIds.add(leadId);
    convertedLeadIds.add(leadId);
    if (appointment.status === "completed") completedLeadIds.add(leadId);
  }
  for (const job of input.jobs) {
    if (job.status !== "completed" || !job.appointmentId) continue;
    const leadId = leadByAppointmentId.get(job.appointmentId);
    if (leadId) completedLeadIds.add(leadId);
  }
  for (const leadId of completedStatusLeadIds) {
    bookedLeadIds.add(leadId);
    completedLeadIds.add(leadId);
  }

  const counts = [
    { key: "leads" as const, label: "Leads captured", count: leadIds.size },
    { key: "customers" as const, label: "Converted customers", count: convertedLeadIds.size },
    { key: "booked" as const, label: "Booked", count: bookedLeadIds.size },
    { key: "completed" as const, label: "Completed jobs", count: completedLeadIds.size },
  ];
  const stages = counts.map((stage, index) => ({
    ...stage,
    stepRate: index === 0 ? null : rate(stage.count, counts[index - 1].count),
    overallRate: index === 0 ? null : rate(stage.count, counts[0].count),
  }));

  return {
    stages,
    quoteLeadCount: quotedLeadIds.size,
    estimatedLeadCount: estimatedLeadIds.size,
    leadToBookingRate: rate(bookedLeadIds.size, leadIds.size),
    leadToCompletionRate: rate(completedLeadIds.size, leadIds.size),
  };
}

type Interval = { start: Date; end: Date };

type UtilizationInput = {
  window: Pick<ReportWindow, "start" | "end">;
  timeZone: string;
  resources: readonly { id: string; name: string; type: string; active: boolean }[];
  businessHours: readonly {
    weekday: number;
    open: string | null;
    close: string | null;
    closed: boolean;
  }[];
  blocks: readonly {
    resourceId: string | null;
    staffUserId: string | null;
    startsAt: Date;
    endsAt: Date;
  }[];
  appointments: readonly {
    resourceId: string | null;
    status: string;
    startsAt: Date;
    endsAt: Date;
  }[];
};

function parseTime(value: string): { hour: number; minute: number } | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

function clipInterval(interval: Interval, window: Interval): Interval | null {
  const start = new Date(Math.max(interval.start.getTime(), window.start.getTime()));
  const end = new Date(Math.min(interval.end.getTime(), window.end.getTime()));
  return start < end ? { start, end } : null;
}

function mergedMinutes(intervals: readonly Interval[]): number {
  const sorted = intervals
    .filter((interval) => interval.start < interval.end)
    .map((interval) => ({ start: interval.start.getTime(), end: interval.end.getTime() }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (sorted.length === 0) return 0;
  let minutes = 0;
  let start = sorted[0].start;
  let end = sorted[0].end;
  for (const interval of sorted.slice(1)) {
    if (interval.start <= end) {
      end = Math.max(end, interval.end);
    } else {
      minutes += (end - start) / 60_000;
      start = interval.start;
      end = interval.end;
    }
  }
  return minutes + (end - start) / 60_000;
}

function summedMinutes(intervals: readonly Interval[]): number {
  return intervals.reduce(
    (minutes, interval) => minutes + (interval.end.getTime() - interval.start.getTime()) / 60_000,
    0,
  );
}

function openIntervals(input: UtilizationInput): Interval[] {
  const hoursByWeekday = new Map(input.businessHours.map((hours) => [hours.weekday, hours]));
  const localStart = localDateParts(input.window.start, input.timeZone);
  const localEnd = localDateParts(new Date(input.window.end.getTime() - 1), input.timeZone);
  const startKey = Date.UTC(localStart.year, localStart.month - 1, localStart.day);
  const endKey = Date.UTC(localEnd.year, localEnd.month - 1, localEnd.day);
  const result: Interval[] = [];

  for (let key = startKey; key <= endKey; key += DAY_MS) {
    const day = new Date(key);
    const hours = hoursByWeekday.get(day.getUTCDay());
    if (!hours || hours.closed || !hours.open || !hours.close) continue;
    const open = parseTime(hours.open);
    const close = parseTime(hours.close);
    if (!open || !close) continue;
    const year = day.getUTCFullYear();
    const month = day.getUTCMonth() + 1;
    const date = day.getUTCDate();
    const startsAt = zonedToUtc(input.timeZone, year, month, date, open.hour, open.minute);
    let closesAt = zonedToUtc(input.timeZone, year, month, date, close.hour, close.minute);
    if (closesAt <= startsAt) {
      const next = new Date(key + DAY_MS);
      closesAt = zonedToUtc(
        input.timeZone,
        next.getUTCFullYear(),
        next.getUTCMonth() + 1,
        next.getUTCDate(),
        close.hour,
        close.minute,
      );
    }
    const clipped = clipInterval(
      { start: startsAt, end: closesAt },
      { start: input.window.start, end: input.window.end },
    );
    if (clipped) result.push(clipped);
  }
  return result;
}

function blockedMinutes(open: readonly Interval[], blocks: readonly Interval[]): number {
  const overlaps: Interval[] = [];
  for (const availability of open) {
    for (const block of blocks) {
      const overlap = clipInterval(block, availability);
      if (overlap) overlaps.push(overlap);
    }
  }
  return mergedMinutes(overlaps);
}

export function computeResourceUtilization(input: UtilizationInput): UtilizationSummary {
  const open = openIntervals(input);
  const openMinutes = mergedMinutes(open);
  const reportWindow = { start: input.window.start, end: input.window.end };
  const appointments = input.appointments.filter(
    (appointment) =>
      !NON_CAPACITY_STATUSES.has(appointment.status) && appointment.startsAt < appointment.endsAt,
  );

  const resources = input.resources
    .filter((resource) => resource.active)
    .map((resource) => {
      const resourceBlocks = input.blocks
        .filter(
          (block) =>
            block.resourceId === resource.id ||
            (block.resourceId === null && block.staffUserId === null),
        )
        .map((block) => ({ start: block.startsAt, end: block.endsAt }));
      const availableMinutes = Math.max(0, openMinutes - blockedMinutes(open, resourceBlocks));
      const bookedMinutes = mergedMinutes(
        appointments
          .filter((appointment) => appointment.resourceId === resource.id)
          .map((appointment) =>
            clipInterval(
              { start: appointment.startsAt, end: appointment.endsAt },
              reportWindow,
            ),
          )
          .filter((interval): interval is Interval => interval !== null),
      );
      return {
        resourceId: resource.id,
        name: resource.name,
        type: resource.type,
        bookedMinutes,
        availableMinutes,
        utilizationRate: rate(bookedMinutes, availableMinutes),
      };
    })
    .sort((a, b) => b.bookedMinutes - a.bookedMinutes || a.name.localeCompare(b.name));

  const bookedMinutes = resources.reduce((sum, resource) => sum + resource.bookedMinutes, 0);
  const availableMinutes = resources.reduce((sum, resource) => sum + resource.availableMinutes, 0);
  // Unassigned appointments are separate pieces of work, so overlapping rows
  // must be added rather than unioned as they are for one concrete resource.
  const unassignedBookedMinutes = summedMinutes(
    appointments
      .filter((appointment) => appointment.resourceId === null)
      .map((appointment) =>
        clipInterval({ start: appointment.startsAt, end: appointment.endsAt }, reportWindow),
      )
      .filter((interval): interval is Interval => interval !== null),
  );
  return {
    resources,
    bookedMinutes,
    availableMinutes,
    utilizationRate: rate(bookedMinutes, availableMinutes),
    unassignedBookedMinutes,
  };
}

function unique<T>(values: readonly (T | null | undefined)[]): T[] {
  return [...new Set(values.filter((value): value is T => value !== null && value !== undefined))];
}

/** Loads one complete reporting snapshot. All calculations remain in the pure helpers above. */
export async function getReportingSnapshot(range: ReportRange, now = new Date()): Promise<ReportingSnapshot> {
  const settings = await getSettings();
  const window = resolveReportWindow(range, settings.timezone, now);
  const paymentOccurredInWindow = or(
    and(
      isNotNull(schema.payments.receivedAt),
      gte(schema.payments.receivedAt, window.start),
      lt(schema.payments.receivedAt, window.end),
    ),
    and(
      isNull(schema.payments.receivedAt),
      gte(schema.payments.createdAt, window.start),
      lt(schema.payments.createdAt, window.end),
    ),
  );

  const [paymentRows, leadRows, resourceRows, hoursRows, blockRows, utilizationAppointments] =
    await Promise.all([
      db()
        .select({
          id: schema.payments.id,
          invoiceId: schema.payments.invoiceId,
          appointmentId: schema.payments.appointmentId,
          customerId: schema.payments.customerId,
          kind: schema.payments.kind,
          provider: schema.payments.provider,
          amountCents: schema.payments.amountCents,
          status: schema.payments.status,
        })
        .from(schema.payments)
        .where(and(eq(schema.payments.status, "succeeded"), paymentOccurredInWindow)),
      db()
        .select({
          id: schema.leads.id,
          status: schema.leads.status,
          convertedCustomerId: schema.leads.convertedCustomerId,
        })
        .from(schema.leads)
        .where(and(gte(schema.leads.createdAt, window.start), lt(schema.leads.createdAt, window.end))),
      db()
        .select({ id: schema.resources.id, name: schema.resources.name, type: schema.resources.type, active: schema.resources.active })
        .from(schema.resources)
        .where(eq(schema.resources.active, true)),
      db()
        .select({
          weekday: schema.businessHours.weekday,
          open: schema.businessHours.open,
          close: schema.businessHours.close,
          closed: schema.businessHours.closed,
        })
        .from(schema.businessHours),
      db()
        .select({
          resourceId: schema.scheduleBlocks.resourceId,
          staffUserId: schema.scheduleBlocks.staffUserId,
          startsAt: schema.scheduleBlocks.startsAt,
          endsAt: schema.scheduleBlocks.endsAt,
        })
        .from(schema.scheduleBlocks)
        .where(
          and(
            lt(schema.scheduleBlocks.startsAt, window.end),
            gt(schema.scheduleBlocks.endsAt, window.start),
          ),
        ),
      db()
        .select({
          resourceId: schema.appointments.resourceId,
          status: schema.appointments.status,
          startsAt: schema.appointments.startsAt,
          endsAt: schema.appointments.endsAt,
        })
        .from(schema.appointments)
        .where(
          and(
            lt(schema.appointments.startsAt, window.end),
            gt(schema.appointments.endsAt, window.start),
          ),
        ),
    ]);

  // Accrual-basis tax needs invoices ISSUED in the window, which is a different
  // set from the invoices those payments belong to. Backdated invoices report
  // against their invoice_date; older rows fall back to created_at.
  const invoiceIssuedInWindow = or(
    and(
      isNotNull(schema.invoices.invoiceDate),
      gte(schema.invoices.invoiceDate, window.start),
      lt(schema.invoices.invoiceDate, window.end),
    ),
    and(
      isNull(schema.invoices.invoiceDate),
      gte(schema.invoices.createdAt, window.start),
      lt(schema.invoices.createdAt, window.end),
    ),
  );
  const taxInvoiceRows = await db()
    .select({
      status: schema.invoices.status,
      subtotalCents: schema.invoices.subtotalCents,
      discountCents: schema.invoices.discountCents,
      taxCents: schema.invoices.taxCents,
      taxExempt: schema.invoices.taxExempt,
      taxExemptReason: schema.invoices.taxExemptReason,
      tipCents: schema.invoices.tipCents,
    })
    .from(schema.invoices)
    .where(invoiceIssuedInWindow);

  const invoiceIds = unique(paymentRows.map((payment) => payment.invoiceId));
  const invoiceRows = invoiceIds.length
    ? await db()
        .select({ id: schema.invoices.id, jobId: schema.invoices.jobId, customerId: schema.invoices.customerId })
        .from(schema.invoices)
        .where(inArray(schema.invoices.id, invoiceIds))
    : [];
  const jobIds = unique(invoiceRows.map((invoice) => invoice.jobId));
  const revenueJobRows = jobIds.length
    ? await db()
        .select({ id: schema.jobs.id, appointmentId: schema.jobs.appointmentId, customerId: schema.jobs.customerId })
        .from(schema.jobs)
        .where(inArray(schema.jobs.id, jobIds))
    : [];
  const revenueAppointmentIds = unique([
    ...paymentRows.map((payment) => payment.appointmentId),
    ...revenueJobRows.map((job) => job.appointmentId),
  ]);
  const revenueAppointmentRows = revenueAppointmentIds.length
    ? await db()
        .select({
          id: schema.appointments.id,
          customerId: schema.appointments.customerId,
          attribution: schema.appointments.attribution,
        })
        .from(schema.appointments)
        .where(inArray(schema.appointments.id, revenueAppointmentIds))
    : [];
  const revenueCustomerIds = unique([
    ...paymentRows.map((payment) => payment.customerId),
    ...invoiceRows.map((invoice) => invoice.customerId),
    ...revenueJobRows.map((job) => job.customerId),
    ...revenueAppointmentRows.map((appointment) => appointment.customerId),
  ]);
  const revenueCustomerRows = revenueCustomerIds.length
    ? await db()
        .select({ id: schema.customers.id, sourceLeadId: schema.customers.sourceLeadId })
        .from(schema.customers)
        .where(inArray(schema.customers.id, revenueCustomerIds))
    : [];
  const sourceLeadIds = unique(revenueCustomerRows.map((customer) => customer.sourceLeadId));
  const sourceLeadRows = sourceLeadIds.length
    ? await db()
        .select({ id: schema.leads.id, attribution: schema.leads.attribution })
        .from(schema.leads)
        .where(inArray(schema.leads.id, sourceLeadIds))
    : [];
  const sourceContext: SourceContext = {
    appointmentsById: new Map(revenueAppointmentRows.map((row) => [row.id, row])),
    invoicesById: new Map(invoiceRows.map((row) => [row.id, row])),
    jobsById: new Map(revenueJobRows.map((row) => [row.id, row])),
    customersById: new Map(revenueCustomerRows.map((row) => [row.id, row])),
    leadsById: new Map(sourceLeadRows.map((row) => [row.id, row])),
  };
  const attributedPayments = paymentRows.map((payment) => ({
    ...payment,
    source: resolvePaymentSource(payment, sourceContext),
  }));

  const cohortLeadIds = leadRows.map((lead) => lead.id);
  const quoteRows = cohortLeadIds.length
    ? await db()
        .select({ id: schema.quoteRequests.id, leadId: schema.quoteRequests.leadId })
        .from(schema.quoteRequests)
        .where(inArray(schema.quoteRequests.leadId, cohortLeadIds))
    : [];
  const quoteIds = quoteRows.map((quote) => quote.id);
  const estimateRows = quoteIds.length
    ? await db()
        .select({ id: schema.estimates.id, quoteRequestId: schema.estimates.quoteRequestId })
        .from(schema.estimates)
        .where(inArray(schema.estimates.quoteRequestId, quoteIds))
    : [];
  const convertedCustomerIds = unique(leadRows.map((lead) => lead.convertedCustomerId));
  const sourceCustomerRows = cohortLeadIds.length
    ? await db()
        .select({ id: schema.customers.id, sourceLeadId: schema.customers.sourceLeadId })
        .from(schema.customers)
        .where(inArray(schema.customers.sourceLeadId, cohortLeadIds))
    : [];
  const funnelCustomerIds = unique([
    ...convertedCustomerIds,
    ...sourceCustomerRows.map((customer) => customer.id),
  ]);
  const estimateIds = estimateRows.map((estimate) => estimate.id);
  const appointmentScope = [
    ...(funnelCustomerIds.length ? [inArray(schema.appointments.customerId, funnelCustomerIds)] : []),
    ...(estimateIds.length ? [inArray(schema.appointments.estimateId, estimateIds)] : []),
  ];
  const funnelAppointments = appointmentScope.length
    ? await db()
        .select({
          id: schema.appointments.id,
          customerId: schema.appointments.customerId,
          estimateId: schema.appointments.estimateId,
          status: schema.appointments.status,
        })
        .from(schema.appointments)
        .where(and(or(...appointmentScope), lt(schema.appointments.createdAt, window.end)))
    : [];
  const funnelAppointmentIds = funnelAppointments.map((appointment) => appointment.id);
  const funnelJobs = funnelAppointmentIds.length
    ? await db()
        .select({ appointmentId: schema.jobs.appointmentId, status: schema.jobs.status })
        .from(schema.jobs)
        .where(inArray(schema.jobs.appointmentId, funnelAppointmentIds))
    : [];

  return {
    window,
    timezone: settings.timezone,
    currency: settings.currency,
    revenue: summarizeRevenue(paymentRows),
    sourceRevenue: groupRevenueBySource(attributedPayments),
    funnel: computeLeadFunnel({
      leads: leadRows,
      quotes: quoteRows,
      estimates: estimateRows,
      customers: sourceCustomerRows,
      appointments: funnelAppointments,
      jobs: funnelJobs,
    }),
    utilization: computeResourceUtilization({
      window,
      timeZone: settings.timezone,
      resources: resourceRows,
      businessHours: hoursRows,
      blocks: blockRows,
      appointments: utilizationAppointments,
    }),
    tax: summarizeTax(taxInvoiceRows),
    discounts: summarizeDiscounts(taxInvoiceRows),
    paymentMethods: summarizePaymentMethods(paymentRows),
    giftCards: await giftCardTotals(window),
  };
}
