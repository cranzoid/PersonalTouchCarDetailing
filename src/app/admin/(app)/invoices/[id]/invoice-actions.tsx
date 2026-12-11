"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { formatCents } from "@/lib/money";
import { PAYMENT_METHOD_TAXABLE, TIP_PRESET_BP, type ManualPaymentMethod } from "@/lib/types";
import { MAX_CC_RECIPIENTS, splitCcInput } from "@/lib/email";
import {
  sendInvoiceAction,
  recordPaymentAction,
  issueRefundAction,
  cancelInvoiceAction,
  setInvoiceTaxExemptAction,
  setInvoiceDiscountAction,
  setInvoiceTipAction,
} from "../actions";
import { TerminalCollect } from "./terminal-collect";
import { GiftCardRedeem } from "./gift-card-redeem";

const PAYMENT_METHODS = [
  { value: "cash", label: "Cash" },
  { value: "cheque", label: "Cheque" },
  { value: "etransfer", label: "E-transfer" },
  { value: "card_terminal", label: "Card terminal" },
] as const;

const MANUAL_REFUND_METHODS = [
  { value: "cash", label: "Cash (already returned)" },
  { value: "cheque", label: "Cheque (already written)" },
  { value: "etransfer", label: "E-transfer (already sent)" },
  { value: "card_terminal", label: "Card terminal (already issued)" },
] as const;

function newIdempotencyKey(kind: "payment" | "refund"): string {
  return `${kind}_${globalThis.crypto.randomUUID()}`;
}

export function InvoiceActions({
  invoiceId,
  initialCc,
  accountCc,
  customerId,
  status,
  balanceCents,
  untaxedBalanceCents,
  taxSettled,
  currency,
  netPaidCents,
  cardRefundableCents,
  manualRefundableCents,
  giftCardRefundableCents,
  giftCardAccepted,
  terminalReady,
  taxExempt,
  taxLabel,
  tipCents,
  tipBasisBp,
  tipBaseCents,
  canDiscount,
  subtotalCents,
  discountCents,
  discountReason,
}: {
  invoiceId: string;
  /**
   * Who the last send copied. Prefilled into the CC box so a re-send keeps them
   * by default — the action replaces the stored list outright, and an empty box
   * on a re-send would quietly drop the bookkeeper off the eventual receipt.
   */
  initialCc: string[];
  /** Saved on the fleet account. Every send copies these without being asked. */
  accountCc: string[];
  customerId: string;
  status: string;
  balanceCents: number;
  /**
   * What would be owing if this payment strips the tax. Equal to
   * `balanceCents` whenever nothing can change — a settled or exempt invoice.
   */
  untaxedBalanceCents: number;
  /** True once a payment or a staff exemption has fixed the tax treatment. */
  taxSettled: boolean;
  currency: string;
  netPaidCents: number;
  cardRefundableCents: number;
  manualRefundableCents: number;
  /** Paid from a gift card; it can only go back onto that card. */
  giftCardRefundableCents: number;
  /** False for membership charges, which a gift card can't pay. */
  giftCardAccepted: boolean;
  /** A Smart Terminal device code is configured, so "Collect on terminal" can work. */
  terminalReady: boolean;
  taxExempt: boolean;
  taxLabel: string;
  /** Gratuity currently on the invoice. */
  tipCents: number;
  /** Set when that gratuity was chosen as a percentage (1500 = 15%). */
  tipBasisBp: number | null;
  /**
   * What a percentage tip is taken from — the discounted, pre-tax work. Sent
   * from the server so the preview beside each button is the same number the
   * action will compute, rather than a second derivation that can drift.
   */
  tipBaseCents: number;
  /** Unpaid and not cancelled. A booking deposit does not count as paid. */
  canDiscount: boolean;
  subtotalCents: number;
  discountCents: number;
  discountReason: string | null;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [delivery, setDelivery] = useState<"email" | "sms" | null>(null);
  const [ccInput, setCcInput] = useState(initialCc.join(", "));
  const [showCc, setShowCc] = useState(initialCc.length > 0);
  const [ccSent, setCcSent] = useState<string[]>([]);

  const [method, setMethod] = useState<(typeof PAYMENT_METHODS)[number]["value"]>("cash");
  // Cash and e-transfer strip the tax when the payment is recorded, so the
  // amount actually owing depends on the method picked right here. Getting this
  // wrong is how staff end up tendering the taxed figure and being refused.
  //
  // "Customer is paying HST" overrides that for one payment: some cash
  // customers want HST on their receipt (to be reimbursed by an employer) and
  // pay it. The box only exists while the treatment is still open.
  const [keepTax, setKeepTax] = useState(false);
  const canKeepTax = !taxSettled && !PAYMENT_METHOD_TAXABLE[method] && untaxedBalanceCents !== balanceCents;
  const stripsTax = !taxSettled && !PAYMENT_METHOD_TAXABLE[method] && !(canKeepTax && keepTax);
  const dueCents = stripsTax ? untaxedBalanceCents : balanceCents;
  const [amount, setAmount] = useState("");
  const [paymentIdempotencyKey, setPaymentIdempotencyKey] = useState(() => newIdempotencyKey("payment"));
  const [refundAmount, setRefundAmount] = useState("");
  const [refundReason, setRefundReason] = useState("");
  const [refundMessage, setRefundMessage] = useState<string | null>(null);
  const [refundMethod, setRefundMethod] = useState<"card" | "gift_card" | ManualPaymentMethod>(
    cardRefundableCents > 0 ? "card" : manualRefundableCents > 0 ? "cash" : "gift_card",
  );
  const [refundIdempotencyKey, setRefundIdempotencyKey] = useState(() => newIdempotencyKey("refund"));
  const [cancelReason, setCancelReason] = useState("");
  const [showCancel, setShowCancel] = useState(false);
  const [showTax, setShowTax] = useState(false);
  const [taxReason, setTaxReason] = useState("");
  const [tipAmount, setTipAmount] = useState("");
  const [discountMode, setDiscountMode] = useState<"amount" | "percent">("amount");
  const [discountValue, setDiscountValue] = useState("");
  const [discountNote, setDiscountNote] = useState(discountReason ?? "");
  const discountEntered = Math.round(Number(discountValue || 0) * 100);
  // A preview only; the server works the figure out again from its own subtotal.
  const discountPreviewCents =
    discountMode === "percent" ? Math.round((subtotalCents * discountEntered) / 10000) : discountEntered;

  const canSend = ["draft", "sent", "partially_paid", "overdue"].includes(status);
  const canTakePayment = balanceCents > 0 && !["cancelled", "refunded"].includes(status);
  const canRefund = netPaidCents > 0 && cardRefundableCents + manualRefundableCents + giftCardRefundableCents > 0;
  const canCancel = ["draft", "sent", "overdue"].includes(status) && netPaidCents === 0;
  // Totals are an immutable snapshot once money has moved against the invoice.
  const canChangeTax = ["draft", "sent", "overdue"].includes(status) && netPaidCents === 0;
  // A tip is deliberately NOT held to that rule. Customers decide to tip when
  // they pay and sometimes after, so the one moment staff most need this is on
  // an invoice that already shows as paid.
  const canTip = !["cancelled", "refunded"].includes(status);

  async function changeTaxExemption(next: boolean) {
    setBusy(true);
    setError(null);
    const res = await setInvoiceTaxExemptAction({
      invoiceId,
      taxExempt: next,
      reason: next ? taxReason : undefined,
    });
    setBusy(false);
    if (!res.ok) return setError(res.error);
    setShowTax(false);
    setTaxReason("");
    router.refresh();
  }

  async function changeDiscount(remove: boolean) {
    if (!remove && !(discountEntered > 0)) {
      setError("Enter a discount");
      return;
    }
    setBusy(true);
    setError(null);
    const res = await setInvoiceDiscountAction({
      invoiceId,
      ...(remove
        ? { discountCents: 0 }
        : discountMode === "percent"
          ? { discountPercentBp: discountEntered }
          : { discountCents: discountEntered }),
      reason: remove ? undefined : discountNote,
    });
    setBusy(false);
    if (!res.ok) return setError(res.error);
    setDiscountValue("");
    if (remove) setDiscountNote("");
    router.refresh();
  }

  async function setTip(args: { basisPoints?: number; tipCents?: number }) {
    setBusy(true);
    setError(null);
    const res = await setInvoiceTipAction({ invoiceId, ...args });
    setBusy(false);
    if (!res.ok) return setError(res.error);
    setTipAmount("");
    router.refresh();
  }

  async function applyTipAmount() {
    const cents = Math.round(Number(tipAmount) * 100);
    if (!Number.isFinite(cents) || cents < 0) {
      setError("Enter a tip amount");
      return;
    }
    await setTip({ tipCents: cents });
  }

  async function send() {
    setBusy(true);
    setError(null);
    const res = await sendInvoiceAction({ invoiceId, cc: splitCcInput(ccInput) });
    setBusy(false);
    if (res.ok) {
      setLink(res.link);
      setDelivery(res.delivery);
      setCcSent(res.cc);
      router.refresh();
    } else setError(res.error);
  }

  async function recordPayment() {
    const cents = Math.round(Number(amount) * 100);
    if (!cents || cents <= 0) {
      setError("Enter a payment amount");
      return;
    }
    setBusy(true);
    setError(null);
    const res = await recordPaymentAction({
      invoiceId,
      method,
      amountCents: cents,
      idempotencyKey: paymentIdempotencyKey,
      keepTax: canKeepTax && keepTax,
    });
    setBusy(false);
    if (res.ok) {
      setAmount("");
      setKeepTax(false);
      setPaymentIdempotencyKey(newIdempotencyKey("payment"));
      router.refresh();
    } else setError(res.error);
  }

  async function refund() {
    const cents = Math.round(Number(refundAmount) * 100);
    if (!cents || cents <= 0) {
      setError("Enter a refund amount");
      return;
    }
    if (!refundReason.trim()) {
      setError("A reason is required for a refund");
      return;
    }
    setBusy(true);
    setError(null);
    setRefundMessage(null);
    const res = await issueRefundAction({
      invoiceId,
      amountCents: cents,
      reason: refundReason.trim(),
      idempotencyKey: refundIdempotencyKey,
      method: refundMethod,
    });
    setBusy(false);
    if (res.ok) {
      setRefundMessage(
        res.status === "pending"
          ? "Helcim accepted the request and is still processing it. The invoice will update after confirmation."
          : refundMethod === "card"
            ? "Refunded to the card through Helcim."
            : refundMethod === "gift_card"
              ? "Put back onto the gift card."
              : "Refund recorded successfully.",
      );
      setRefundAmount("");
      setRefundReason("");
      setRefundIdempotencyKey(newIdempotencyKey("refund"));
      router.refresh();
    } else setError(res.error);
  }

  async function cancel() {
    if (!cancelReason.trim()) {
      setError("A reason is required to cancel");
      return;
    }
    setBusy(true);
    setError(null);
    const res = await cancelInvoiceAction({ invoiceId, reason: cancelReason.trim() });
    setBusy(false);
    if (res.ok) router.refresh();
    else setError(res.error);
  }

  const input = "rounded-lg border border-ink-600 bg-ink-950 px-3 py-2 text-sm text-white";

  if (!canSend && !canTakePayment && !canRefund && !canCancel && !canDiscount) {
    return (
      <section className="mt-8 rounded-xl border border-ink-800 p-5">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-400">Actions</h2>
        <p className="mt-2 text-sm text-ink-500">No actions available for a {status.replaceAll("_", " ")} invoice.</p>
      </section>
    );
  }

  return (
    <section className="mt-8 space-y-6 rounded-xl border border-ink-800 p-5">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-400">Actions</h2>

      {canSend && (
        <div>
          <button
            onClick={send}
            disabled={busy}
            className="rounded-lg bg-accent-400 px-5 py-2.5 text-sm font-semibold text-ink-950 hover:bg-accent-300 disabled:opacity-40"
          >
            {status === "draft" ? "Send to Customer" : "Re-send (new link)"}
          </button>
          <p className="mt-2 text-xs text-ink-500">
            Generates a secure link where the customer can view the invoice and pay online.
          </p>
          {accountCc.length > 0 && (
            <p className="mt-2 break-words text-xs text-ink-300">
              Also emailed to {accountCc.join(", ")}, saved on this fleet account.{" "}
              <Link href={`/admin/fleet/${customerId}`} className="text-accent-400 hover:underline">
                Change
              </Link>
            </p>
          )}
          {!showCc ? (
            <button
              type="button"
              onClick={() => setShowCc(true)}
              className="mt-2 text-xs text-accent-400 hover:underline"
            >
              Add a CC
            </button>
          ) : (
            <div className="mt-3">
              <label className="block text-xs text-ink-400">
                CC (optional) — separate addresses with a comma
                <input
                  className={`${input} mt-1 block w-full`}
                  value={ccInput}
                  onChange={(event) => setCcInput(event.target.value)}
                  placeholder="accounts@company.com, manager@company.com"
                />
              </label>
              {/* Anyone copied receives the same secure link, which can be used
                  to pay. Staff need to know that before typing an address. */}
              <p className="mt-1 text-xs text-amber-300">
                Anyone CC&apos;d can view and pay this invoice, and will also receive the
                payment receipt. Up to {MAX_CC_RECIPIENTS} addresses.
              </p>
              <button
                type="button"
                onClick={() => {
                  setShowCc(false);
                  setCcInput("");
                }}
                className="mt-1 text-xs text-ink-500 hover:underline"
              >
                Remove CC
              </button>
            </div>
          )}
          {link && (
            <div className="mt-2 rounded-lg bg-ink-900 p-3 text-xs">
              <p className={delivery ? "text-emerald-300" : "text-amber-300"}>
                {delivery ? `Link sent by ${delivery}.` : "Link created but was not sent; copy it below."}
              </p>
              {ccSent.length > 0 && (
                <p className="mt-1 text-emerald-300">Copied to {ccSent.join(", ")}.</p>
              )}
              {delivery === "sms" && (ccInput.trim().length > 0 || accountCc.length > 0) && (
                <p className="mt-1 text-amber-300">
                  The invoice template is set to SMS, so no CC was sent.
                </p>
              )}
              <p className="mt-1 break-all font-mono text-emerald-300">{link}</p>
            </div>
          )}
        </div>
      )}

      {canDiscount && (
        <div className="border-t border-ink-800 pt-5">
          <p className="text-sm font-medium text-white">Discount</p>
          <p className="mt-1 text-xs text-ink-500">
            {discountCents > 0
              ? `${formatCents(discountCents, currency)} off now. A new discount replaces it, so enter the full amount to take off.`
              : `Comes off before ${taxLabel}.`}
            {status !== "draft" && " Re-send the invoice afterwards so the customer sees the new total."}
          </p>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <label className="block text-xs text-ink-400">
              {discountMode === "percent" ? "Percent off" : "Amount off"}
              <input
                type="number"
                min="0"
                step="0.01"
                className={`${input} mt-1 block w-32`}
                value={discountValue}
                onChange={(e) => setDiscountValue(e.target.value)}
                placeholder={discountMode === "percent" ? "10" : "25.00"}
              />
            </label>
            <div className="flex overflow-hidden rounded-lg border border-ink-600">
              {(["amount", "percent"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={discountMode === mode}
                  onClick={() => setDiscountMode(mode)}
                  className={`px-3 py-2 text-sm ${
                    discountMode === mode ? "bg-accent-400 font-semibold text-ink-950" : "text-ink-300"
                  }`}
                >
                  {mode === "amount" ? "$" : "%"}
                </button>
              ))}
            </div>
            <label className="block grow text-xs text-ink-400">
              Why? (optional, shown on the invoice)
              <input
                className={`${input} mt-1 block w-full`}
                maxLength={200}
                value={discountNote}
                onChange={(e) => setDiscountNote(e.target.value)}
                placeholder="e.g. Repeat customer"
              />
            </label>
            <button
              type="button"
              onClick={() => void changeDiscount(false)}
              disabled={busy || discountValue.trim() === ""}
              className="rounded-lg border border-ink-600 px-4 py-2 text-sm font-medium text-ink-200 hover:bg-ink-800 disabled:opacity-40"
            >
              Apply discount
            </button>
            {discountCents > 0 && (
              <button
                type="button"
                onClick={() => void changeDiscount(true)}
                disabled={busy}
                className="rounded-lg border border-ink-700 px-4 py-2 text-sm font-medium text-ink-400 hover:bg-ink-800 disabled:opacity-40"
              >
                Remove
              </button>
            )}
          </div>
          {discountPreviewCents > 0 && (
            <p className="mt-2 text-xs text-ink-500">= {formatCents(discountPreviewCents, currency)} off the subtotal</p>
          )}
        </div>
      )}

      {canTip && (
        <div className="border-t border-ink-800 pt-5">
          <p className="text-sm font-medium text-white">Tip</p>
          <p className="mt-1 text-xs text-ink-500">
            {tipCents > 0
              ? `${formatCents(tipCents, currency)}${tipBasisBp ? ` (${(tipBasisBp / 100).toFixed(tipBasisBp % 100 === 0 ? 0 : 2)}%)` : ""} on this invoice.`
              : "A gratuity is added on top of the total and carries no " + taxLabel + "."}
          </p>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            {TIP_PRESET_BP.map((bp) => (
              <button
                key={bp}
                type="button"
                onClick={() => void setTip({ basisPoints: bp })}
                disabled={busy}
                className={`rounded-lg border px-3 py-2 text-sm font-medium disabled:opacity-40 ${
                  tipBasisBp === bp
                    ? "border-accent-400 bg-accent-400/10 text-accent-300"
                    : "border-ink-600 text-ink-200 hover:bg-ink-800"
                }`}
              >
                {bp / 100}%
                {/* The dollar figure beside the percentage, because that is
                    what staff read back to the customer. */}
                <span className="ml-1 text-xs text-ink-500">
                  {formatCents(Math.round((tipBaseCents * bp) / 10000), currency)}
                </span>
              </button>
            ))}
            <label className="block text-xs text-ink-400">
              Or an amount
              <input
                type="number"
                min="0"
                step="0.01"
                className={`${input} mt-1 block w-32`}
                value={tipAmount}
                onChange={(e) => setTipAmount(e.target.value)}
                placeholder="0.00"
              />
            </label>
            <button
              type="button"
              onClick={applyTipAmount}
              disabled={busy || tipAmount.trim() === ""}
              className="rounded-lg border border-ink-600 px-4 py-2 text-sm font-medium text-ink-200 hover:bg-ink-800 disabled:opacity-40"
            >
              Apply
            </button>
            {tipCents > 0 && (
              <button
                type="button"
                onClick={() => void setTip({ tipCents: 0 })}
                disabled={busy}
                className="rounded-lg border border-ink-700 px-4 py-2 text-sm font-medium text-ink-400 hover:bg-ink-800 disabled:opacity-40"
              >
                Remove
              </button>
            )}
          </div>
          {tipCents > 0 && status === "partially_paid" && netPaidCents > 0 && (
            <p className="mt-2 text-xs text-amber-300">
              Adding the tip reopened this invoice — record the tip as a payment below to settle it.
            </p>
          )}
        </div>
      )}

      {canTakePayment && terminalReady && (
        <TerminalCollect invoiceId={invoiceId} balanceCents={balanceCents} currency={currency} disabled={busy} />
      )}

      {canTakePayment && giftCardAccepted && <GiftCardRedeem invoiceId={invoiceId} balanceCents={balanceCents} currency={currency} disabled={busy} />}

      {canTakePayment && (
        <div className="border-t border-ink-800 pt-5">
          <p className="text-sm font-medium text-white">Record a manual payment</p>
          <p className="mt-1 text-xs text-ink-500">
            Cash, cheque, e-transfer — or a card payment taken on the terminal by hand rather than with the button above.
          </p>
          {!taxSettled && untaxedBalanceCents !== balanceCents && (
            <p className={`mt-2 text-xs ${stripsTax ? "text-amber-300" : "text-ink-500"}`}>
              {stripsTax
                ? `No ${taxLabel} on cash or e-transfer — recording this drops the balance to ${formatCents(untaxedBalanceCents, currency)}.`
                : canKeepTax
                  ? `The customer is paying ${taxLabel}: ${formatCents(balanceCents, currency)} due, and the receipt shows ${taxLabel} collected.`
                  : `${taxLabel} stands on card or cheque: ${formatCents(balanceCents, currency)} due. Cash or e-transfer would be ${formatCents(untaxedBalanceCents, currency)}.`}
            </p>
          )}
          {canKeepTax && (
            <label className="mt-2 flex items-start gap-2 text-xs text-ink-300">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={keepTax}
                onChange={(e) => {
                  setKeepTax(e.target.checked);
                  setAmount("");
                }}
              />
              <span>
                Customer is paying {taxLabel} — keep it on the invoice. Only tick this when they hand over the
                {" "}{formatCents(balanceCents, currency)} including {taxLabel}; it is reported as {taxLabel} collected.
              </span>
            </label>
          )}
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <label className="block text-xs text-ink-400">
              Method
              <select
                className={`${input} mt-1 block`}
                value={method}
                onChange={(e) => setMethod(e.target.value as typeof method)}
              >
                {PAYMENT_METHODS.map((m) => (
                  <option key={m.value} value={m.value}>{m.label}</option>
                ))}
              </select>
            </label>
            <label className="block text-xs text-ink-400">
              Amount
              <input
                type="number"
                min="0"
                step="0.01"
                className={`${input} mt-1 block w-32`}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="0.00"
              />
            </label>
            {/* Paying the exact balance is the overwhelmingly common case, and
                typing a rounded pre-tax figure was leaving invoices stuck at
                "partially paid". */}
            <button
              type="button"
              onClick={() => setAmount((dueCents / 100).toFixed(2))}
              disabled={busy}
              className="rounded-lg border border-ink-600 px-4 py-2 text-sm font-medium text-ink-200 hover:bg-ink-800 disabled:opacity-40"
            >
              Pay in full
            </button>
            <button
              onClick={recordPayment}
              disabled={busy}
              className="rounded-lg bg-accent-400 px-4 py-2 text-sm font-semibold text-ink-950 hover:bg-accent-300 disabled:opacity-40"
            >
              Record Payment
            </button>
          </div>
        </div>
      )}

      {canChangeTax && (
        <div className="border-t border-ink-800 pt-5">
          <p className="text-sm font-medium text-white">{taxLabel} treatment</p>
          {taxExempt ? (
            <>
              <p className="mt-1 text-xs text-ink-500">
                No {taxLabel} is being charged on this invoice.
              </p>
              <button
                type="button"
                onClick={() => void changeTaxExemption(false)}
                disabled={busy}
                className="mt-3 rounded-lg border border-ink-600 px-4 py-2 text-sm font-medium text-ink-200 hover:bg-ink-800 disabled:opacity-40"
              >
                Charge {taxLabel} again
              </button>
            </>
          ) : !showTax ? (
            <>
              <p className="mt-1 text-xs text-ink-500">
                {taxLabel} is being charged at the current rate. Removing it recalculates the total.
              </p>
              <button
                type="button"
                onClick={() => setShowTax(true)}
                disabled={busy}
                className="mt-3 rounded-lg border border-ink-600 px-4 py-2 text-sm font-medium text-ink-200 hover:bg-ink-800 disabled:opacity-40"
              >
                Remove {taxLabel} from this invoice
              </button>
            </>
          ) : (
            <div className="mt-3">
              <label className="block text-xs text-ink-400">
                Reason (required — shown on the invoice and the tax report)
                <input
                  className={`${input} mt-1 block w-full`}
                  value={taxReason}
                  onChange={(e) => setTaxReason(e.target.value)}
                  placeholder="e.g. Cash sale, out-of-province customer"
                />
              </label>
              <div className="mt-3 flex gap-2">
                <button
                  type="button"
                  onClick={() => void changeTaxExemption(true)}
                  disabled={busy || !taxReason.trim()}
                  className="rounded-lg bg-accent-400 px-4 py-2 text-sm font-semibold text-ink-950 hover:bg-accent-300 disabled:opacity-40"
                >
                  Remove {taxLabel}
                </button>
                <button
                  type="button"
                  onClick={() => setShowTax(false)}
                  className="rounded-lg border border-ink-600 px-4 py-2 text-sm font-medium text-ink-200 hover:bg-ink-800"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {canRefund && (
        <div className="border-t border-ink-800 pt-5">
          <p className="text-sm font-medium text-white">Issue a refund</p>
          <p className="mt-1 text-xs text-ink-500">
            Card refunds go back to the customer&apos;s card through Helcim. Select a manual route only after returning the funds outside this app.
          </p>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <label className="block text-xs text-ink-400">
              Route
              <select
                className={`${input} mt-1 block`}
                value={refundMethod}
                onChange={(event) => setRefundMethod(event.target.value as typeof refundMethod)}
              >
                {cardRefundableCents > 0 && (
                  <option value="card">Refund to card ({(cardRefundableCents / 100).toFixed(2)} available)</option>
                )}
                {giftCardRefundableCents > 0 && (
                  <option value="gift_card">Back onto the gift card ({(giftCardRefundableCents / 100).toFixed(2)} available)</option>
                )}
                {manualRefundableCents > 0 && MANUAL_REFUND_METHODS.map((refundMethodOption) => (
                  <option key={refundMethodOption.value} value={refundMethodOption.value}>
                    {refundMethodOption.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-xs text-ink-400">
              Amount
              <input
                type="number"
                min="0"
                step="0.01"
                className={`${input} mt-1 block w-32`}
                value={refundAmount}
                onChange={(e) => setRefundAmount(e.target.value)}
                placeholder="0.00"
              />
            </label>
            <label className="block flex-1 text-xs text-ink-400">
              Reason
              <input
                className={`${input} mt-1 block w-full`}
                value={refundReason}
                onChange={(e) => setRefundReason(e.target.value)}
                placeholder="Why is this being refunded?"
              />
            </label>
            <button
              onClick={refund}
              disabled={busy}
              className="rounded-lg border border-amber-800 px-4 py-2 text-sm font-medium text-amber-300 hover:bg-amber-950/40 disabled:opacity-40"
            >
              Issue Refund
            </button>
          </div>
          {refundMessage && <p className="mt-2 text-sm text-emerald-300">{refundMessage}</p>}
        </div>
      )}

      {canCancel && (
        <div className="border-t border-ink-800 pt-5">
          {!showCancel ? (
            <button
              onClick={() => setShowCancel(true)}
              className="text-sm text-red-400 hover:underline"
            >
              Cancel this invoice
            </button>
          ) : (
            <div className="flex flex-wrap items-end gap-2">
              <label className="block flex-1 text-xs text-ink-400">
                Reason
                <input
                  className={`${input} mt-1 block w-full`}
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                  placeholder="Why is this being cancelled?"
                />
              </label>
              <button
                onClick={cancel}
                disabled={busy}
                className="rounded-lg border border-red-800 px-4 py-2 text-sm font-medium text-red-300 hover:bg-red-950/40 disabled:opacity-40"
              >
                Confirm Cancel
              </button>
            </div>
          )}
        </div>
      )}

      {error && <p className="text-sm text-red-400">{error}</p>}
    </section>
  );
}
