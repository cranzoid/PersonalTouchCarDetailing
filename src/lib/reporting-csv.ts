import "server-only";

import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, ne, or } from "drizzle-orm";
import { db, schema } from "@/db";
import { PAYMENT_PROVIDER_LABELS } from "@/lib/payment-labels";
import { getSettings } from "@/lib/settings";
import {
  groupPaymentsByInvoice,
  INVOICE_PAYMENT_LABELS,
  invoiceSettlement,
} from "@/lib/sales-report";
import type { ReportWindow, ReportingSnapshot } from "@/lib/reporting";
import {
  getPeriodWindow,
  listExpenses,
  type BooksSnapshot,
  type PeriodKind,
} from "@/lib/books";

/**
 * CSV exports for the reports screen. Everything is emitted as whole dollars
 * with a period decimal separator so Excel and Google Sheets parse the numbers
 * without a locale prompt.
 */

export const EXPORT_KINDS = ["summary", "invoices", "payments", "pnl", "expenses"] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

/** A plain decimal number, optionally negative — never a formula. */
const NUMERIC = /^-?\d+(\.\d+)?$/;

/**
 * RFC 4180 quoting. The leading-character guard stops spreadsheet apps
 * interpreting a field like "=1+1" or "+A1" as a formula when the file is
 * opened — a well-known CSV injection vector for exported customer names.
 *
 * Well-formed numbers are exempt. A negative money figure — a refund, or a
 * month that lost money — starts with "-" and would otherwise be escaped to
 * "'-2454.50", which Excel imports as TEXT: the accountant's column of figures
 * silently stops summing. "-2454.50" cannot be a formula, so nothing is given
 * up by letting it through.
 */
function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  const raw = String(value);
  const guarded = !NUMERIC.test(raw) && /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(guarded) ? `"${guarded.replaceAll('"', '""')}"` : guarded;
}

function csvRows(rows: (string | number | null | undefined)[][]): string {
  // Excel on Windows needs CRLF and a BOM to read UTF-8 reliably.
  return "﻿" + rows.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

const money = (cents: number) => (cents / 100).toFixed(2);

function localDate(value: Date | null, timeZone: string): string {
  if (!value) return "";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(value);
}

const percent = (rate: number | null) => (rate === null ? "" : (rate * 100).toFixed(1));

/** Headline numbers, one block per report section. */
function summaryCsv(snapshot: ReportingSnapshot): string {
  const rows: (string | number | null)[][] = [
    [
      "Report",
      snapshot.window.custom
        ? `${snapshot.window.from} to ${snapshot.window.to}`
        : `Last ${snapshot.window.days} days`,
    ],
    ["Timezone", snapshot.timezone],
    ["Currency", snapshot.currency],
    [],
    ["Revenue (cash basis)", ""],
    ["Gross received", money(snapshot.revenue.grossCents)],
    ["Refunded", money(snapshot.revenue.refundCents)],
    ["Net revenue", money(snapshot.revenue.netCents)],
    ["Payments", snapshot.revenue.paymentCount],
    ["Refunds", snapshot.revenue.refundCount],
    [],
    ["Tax (invoices issued)", ""],
    ["Invoices issued", snapshot.tax.invoiceCount],
    ["Taxable sales", money(snapshot.tax.taxableBaseCents)],
    ["Tax collected", money(snapshot.tax.taxCollectedCents)],
    ["Non-taxed invoices", snapshot.tax.exemptInvoiceCount],
    ["Non-taxed sales", money(snapshot.tax.exemptBaseCents)],
    // Outside both bases above, and said so in the label: this is what
    // reconciles cash received against sales recorded.
    ["Tips (not a taxable supply)", money(snapshot.tax.tipsCents)],
    [],
    ["Non-taxed reason", "Invoices", "Sales"],
    ...snapshot.tax.exemptReasons.map((r) => [r.reason, r.count, money(r.baseCents)]),
    [],
    ["Gift cards", ""],
    ["Gift cards sold (not sales)", money(snapshot.giftCards.soldCents)],
    ["Gift cards spent on invoices", money(snapshot.giftCards.redeemedCents)],
    ["Gift card balances outstanding today", money(snapshot.giftCards.outstandingCents)],
    [],
    ["Payment method", "Gross", "Refunded", "Net", "Payments"],
    ...snapshot.paymentMethods.map((m) => [
      PAYMENT_PROVIDER_LABELS[m.provider] ?? m.provider,
      money(m.grossCents),
      money(m.refundCents),
      money(m.netCents),
      m.count,
    ]),
    [],
    ["Source", "Gross", "Refunded", "Net"],
    ...snapshot.sourceRevenue.map((s) => [
      s.source,
      money(s.grossCents),
      money(s.refundCents),
      money(s.netCents),
    ]),
    [],
    ["Funnel stage", "Count", "Step rate %", "Overall rate %"],
    ...snapshot.funnel.stages.map((s) => [s.label, s.count, percent(s.stepRate), percent(s.overallRate)]),
    [],
    ["Bay", "Booked minutes", "Available minutes", "Utilization %"],
    ...snapshot.utilization.resources.map((r) => [
      r.name,
      r.bookedMinutes,
      r.availableMinutes,
      percent(r.utilizationRate),
    ]),
  ];
  return csvRows(rows);
}

/** One row per invoice dated in the window, cancelled and drafts too — the HST working paper. */
async function invoicesCsv(window: ReportWindow): Promise<string> {
  const settings = await getSettings();
  const issuedInWindow = or(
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

  const rows = await db()
    .select({
      id: schema.invoices.id,
      number: schema.invoices.number,
      status: schema.invoices.status,
      invoiceDate: schema.invoices.invoiceDate,
      createdAt: schema.invoices.createdAt,
      subtotalCents: schema.invoices.subtotalCents,
      discountCents: schema.invoices.discountCents,
      taxCents: schema.invoices.taxCents,
      taxRateBp: schema.invoices.taxRateBp,
      taxExempt: schema.invoices.taxExempt,
      taxExemptReason: schema.invoices.taxExemptReason,
      tipCents: schema.invoices.tipCents,
      totalCents: schema.invoices.totalCents,
      depositAppliedCents: schema.invoices.depositAppliedCents,
      customerFirstName: schema.customers.firstName,
      customerLastName: schema.customers.lastName,
      companyName: schema.customers.companyName,
    })
    .from(schema.invoices)
    .leftJoin(schema.customers, eq(schema.invoices.customerId, schema.customers.id))
    .where(issuedInWindow)
    .orderBy(asc(schema.invoices.number));

  // Paid and Balance are as of the export, from every payment ever made against
  // the invoice — not just those in the window — and use the same rule as the
  // invoice page and PDF, so a part-paid invoice shows what is actually owed.
  const payments = rows.length
    ? await db()
        .select({
          invoiceId: schema.payments.invoiceId,
          kind: schema.payments.kind,
          status: schema.payments.status,
          amountCents: schema.payments.amountCents,
        })
        .from(schema.payments)
        .where(inArray(schema.payments.invoiceId, rows.map((r) => r.id)))
    : [];
  const paymentsByInvoice = groupPaymentsByInvoice(payments);

  return csvRows([
    [
      "Invoice",
      "Date",
      "Status",
      "Customer",
      "Subtotal",
      "Discount",
      "Taxable base",
      "Tax rate %",
      "Tax",
      "Tax exempt",
      "Exemption reason",
      "Tip",
      "Total",
      "Paid",
      "Balance",
      "Payment",
    ],
    ...rows.map((r) => {
      const settlement = invoiceSettlement(r, paymentsByInvoice.get(r.id) ?? []);
      return [
        `INV-${r.number}`,
        localDate(r.invoiceDate ?? r.createdAt, settings.timezone),
        r.status.replaceAll("_", " "),
        r.companyName || `${r.customerFirstName ?? ""} ${r.customerLastName ?? ""}`.trim(),
        money(r.subtotalCents),
        money(r.discountCents),
        money(r.subtotalCents - r.discountCents),
        (r.taxRateBp / 100).toFixed(2),
        money(r.taxCents),
        r.taxExempt ? "Yes" : "No",
        r.taxExemptReason ?? "",
        money(r.tipCents),
        money(r.totalCents),
        money(settlement.paidCents),
        money(settlement.balanceCents),
        INVOICE_PAYMENT_LABELS[settlement.paymentState],
      ];
    }),
  ]);
}

/** One row per payment received in the window — the cash reconciliation. */
async function paymentsCsv(window: ReportWindow): Promise<string> {
  const settings = await getSettings();
  const receivedInWindow = or(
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

  const rows = await db()
    .select({
      receivedAt: schema.payments.receivedAt,
      createdAt: schema.payments.createdAt,
      provider: schema.payments.provider,
      kind: schema.payments.kind,
      status: schema.payments.status,
      amountCents: schema.payments.amountCents,
      invoiceNumber: schema.invoices.number,
      giftCardId: schema.payments.giftCardId,
    })
    .from(schema.payments)
    .leftJoin(schema.invoices, eq(schema.payments.invoiceId, schema.invoices.id))
    // Spending a gift card moves no money (it was received when the card was
    // bought), so it stays out of a list whose sum is meant to be the net.
    .where(and(receivedInWindow, ne(schema.payments.provider, "gift_card")))
    .orderBy(asc(schema.payments.createdAt));

  return csvRows([
    ["Date", "Invoice", "Method", "Type", "Status", "Amount"],
    ...rows.map((r) => [
      localDate(r.receivedAt ?? r.createdAt, settings.timezone),
      r.invoiceNumber ? `INV-${r.invoiceNumber}` : r.giftCardId ? "Gift card sale" : "",
      PAYMENT_PROVIDER_LABELS[r.provider] ?? r.provider,
      r.kind,
      r.status,
      // Refunds are money out; sign them so a spreadsheet sum is the net.
      `${r.kind === "refund" ? "-" : ""}${money(r.amountCents)}`,
    ]),
  ]);
}

/**
 * Monthly profit and loss, laid out the way the tracker's Monthly Summary tab
 * was: sales, then expenses by category, then the bottom line. The accountant
 * already knows this shape, which is what makes the handover easy.
 */
function pnlCsv(books: BooksSnapshot, taxLabel: string): string {
  const rows: (string | number | null)[][] = [
    ["Profit & loss", books.period.label],
    ["Timezone", books.timezone],
    ["Currency", books.currency],
    ["Basis", `Sales: all invoices including drafts. ${taxLabel}: issued invoices only. Expenses: date paid.`],
    [],
    ["Sales", ""],
    ["Net sales including drafts (before tax)", money(books.pnl.netSalesCents)],
    ["Of which drafts not sent yet", money(books.pnl.draftSalesCents)],
    ["Net sales on issued invoices", money(books.pnl.netSalesCents - books.pnl.draftSalesCents)],
    [`${taxLabel} collected on issued invoices`, money(books.pnl.taxCollectedCents)],
    ["Gross invoiced on issued invoices", money(books.pnl.grossSalesCents)],
    ["Discounts given", money(books.pnl.discountsGivenCents)],
    // Its own line, outside net sales and net profit — see ProfitAndLoss.tipsCents.
    ["Tips collected (not sales)", money(books.pnl.tipsCents)],
    ["Invoices including drafts", books.pnl.invoiceCount],
    ["Draft invoices", books.pnl.draftInvoiceCount],
    [],
    ["Expenses by category", "Payments", `${taxLabel} paid`, "Amount"],
    ...books.pnl.expenses.byCategory.map((entry) => [
      entry.name,
      entry.count,
      money(entry.taxPaidCents),
      money(entry.amountCents),
    ]),
    ["Total expenses", books.pnl.expenses.count, money(books.pnl.expenses.inputTaxCreditCents), money(books.pnl.expenses.totalCents)],
    [],
    ["Bottom line", ""],
    ["Net profit", money(books.pnl.netProfitCents)],
    ["Profit margin %", percent(books.pnl.profitMargin)],
    [],
    [`${taxLabel} position`, ""],
    ["Collected on sales", money(books.tax.collectedCents)],
    ["Input credits on purchases", money(books.tax.inputCreditCents)],
    ["Net to remit", money(books.tax.netOwingCents)],
  ];

  if (books.priorYear) {
    rows.push(
      [],
      ["Compared with", books.priorYear.period.label],
      ["Net sales", money(books.priorYear.pnl.netSalesCents)],
      ["Expenses", money(books.priorYear.pnl.expenses.totalCents)],
      ["Net profit", money(books.priorYear.pnl.netProfitCents)],
    );
  }
  return csvRows(rows);
}

/** Every expense in the period, one row each — the Expenses tab, exported. */
async function expensesCsv(books: BooksSnapshot, taxLabel: string): Promise<string> {
  const period = getPeriodWindow(
    books.period.kind,
    books.period.year,
    books.period.index,
    books.timezone,
  );
  const rows = await listExpenses(period);
  return csvRows([
    ["Date", "Category", "Paid to", "Staff", "Description", "Reference", "Paid by", `${taxLabel} paid`, "Amount"],
    ...rows.map((row) => [
      localDate(row.expenseDate, books.timezone),
      row.categoryName,
      row.paidTo ?? "",
      row.staffName ?? "",
      row.description ?? "",
      row.reference ?? "",
      row.paidBy,
      money(row.taxPaidCents),
      money(row.amountCents),
    ]),
  ]);
}

export async function buildReportCsv(
  kind: ExportKind,
  snapshot: ReportingSnapshot,
  books?: BooksSnapshot,
): Promise<string> {
  if (kind === "summary") return summaryCsv(snapshot);
  if (kind === "invoices") return invoicesCsv(snapshot.window);
  if (kind === "payments") return paymentsCsv(snapshot.window);

  if (!books) throw new Error(`The ${kind} export needs a books snapshot`);
  const settings = await getSettings();
  return kind === "pnl" ? pnlCsv(books, settings.taxLabel) : expensesCsv(books, settings.taxLabel);
}

export const BOOKS_EXPORT_KINDS: readonly ExportKind[] = ["pnl", "expenses"];

/** Narrows an unvalidated query value to a period kind. */
export function parsePeriodKind(value: string | null): PeriodKind {
  return value === "quarter" || value === "year" ? value : "month";
}
