/**
 * Parsing and validation for the CC list on outbound invoice mail: what staff
 * type for one invoice, and what a fleet account has saved for all of them.
 *
 * A CC on an invoice hands the recipient a portal token that can *pay* the
 * invoice, so a mistyped address is not a cosmetic problem. Nothing here
 * silently drops a bad entry: callers get the offending address back and show
 * it to the staff member instead of sending to a shorter list than they typed.
 */

/** Enough addresses for a fleet AP chain, few enough that a paste accident is caught. */
export const MAX_CC_RECIPIENTS = 5;

/** The saved list on a fleet account. Higher: it is typed once and checked. */
export const MAX_ACCOUNT_INVOICE_EMAILS = 10;

/**
 * Not full RFC 5322 — deliberately the same shape check used for suppression
 * keys (src/lib/marketing/suppressions.ts) so an address can never be valid in
 * one place and unrecognizable in the other.
 */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

export type CcParseResult =
  | { ok: true; cc: string[] }
  | { ok: false; error: string };

/**
 * Normalizes a raw CC list typed by staff: splits nothing (the UI already
 * splits), lowercases, drops blanks, removes duplicates and anything equal to
 * the primary recipient, then enforces the cap.
 *
 * `primary` is excluded because Resend would otherwise deliver twice to the
 * same mailbox, and the customer would see their own address in the CC header.
 */
export function parseCcList(
  raw: readonly string[],
  primary?: string | null,
  max: number = MAX_CC_RECIPIENTS,
): CcParseResult {
  const primaryKey = primary ? normalizeEmail(primary) : null;
  const seen = new Set<string>();
  const cc: string[] = [];

  for (const entry of raw) {
    const address = normalizeEmail(entry);
    if (!address) continue;
    if (!EMAIL_SHAPE.test(address)) {
      return { ok: false, error: `"${entry.trim()}" is not a valid email address` };
    }
    if (address === primaryKey) continue;
    if (seen.has(address)) continue;
    seen.add(address);
    cc.push(address);
  }

  if (cc.length > max) {
    return { ok: false, error: `At most ${max} extra email addresses can be added` };
  }
  return { ok: true, cc };
}

/** The saved list that applies to this customer: business accounts only. */
export function accountInvoiceEmails(customer: {
  customerType: string;
  invoiceCcEmails: readonly string[];
}): string[] {
  return customer.customerType === "business" ? [...customer.invoiceCcEmails] : [];
}

/**
 * Who one invoice or receipt is emailed to: the customer, then the account's
 * saved addresses, then whoever staff CC'd on this invoice alone.
 *
 * An account with saved addresses but no main email still gets its invoices —
 * the first saved address is promoted to `to`. A stored entry that no longer
 * parses is skipped, because one bad address must not stop the others.
 */
export function invoiceEmailRecipients(
  customer: { email: string | null; customerType: string; invoiceCcEmails: readonly string[] },
  oneOff: readonly string[],
): { to: string | null; cc: string[] } {
  const primary = customer.email?.trim() || null;
  const saved = accountInvoiceEmails(customer);
  const primaryKey = primary ? normalizeEmail(primary) : null;
  const cc = [...new Set([...saved, ...oneOff].map(normalizeEmail))].filter(
    (address) => EMAIL_SHAPE.test(address) && address !== primaryKey,
  );
  if (primary) return { to: primary, cc };
  if (saved.length === 0) return { to: null, cc };
  return { to: cc[0] ?? null, cc: cc.slice(1) };
}

/** Splits the single free-text field the send panel uses into candidate addresses. */
export function splitCcInput(value: string): string[] {
  return value
    .split(/[,;\n]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}
