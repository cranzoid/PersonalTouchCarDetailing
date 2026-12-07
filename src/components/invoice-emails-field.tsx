"use client";

import { useRef, useState } from "react";
import { MAX_ACCOUNT_INVOICE_EMAILS } from "@/lib/email";

/**
 * The extra invoice addresses on a fleet account, one box each. Submits as
 * repeated `invoiceCcEmails` fields, so read it with `form.getAll`.
 */
export function InvoiceEmailsField({ initial = [], className = "" }: { initial?: string[]; className?: string }) {
  const nextKey = useRef(initial.length);
  const [rows, setRows] = useState(() => initial.map((email, key) => ({ key, email })));

  return (
    <fieldset className={className}>
      <legend className="text-sm font-medium text-white">Also email invoices to</legend>
      <p className="mt-1 text-xs text-ink-500">
        Every invoice and receipt goes to the main email and to each address here. Everyone listed gets the same
        link, which shows all of this account&apos;s invoices and lets them pay.
      </p>
      {rows.map((row, index) => (
        <div key={row.key} className="mt-2 flex items-center gap-3">
          <input
            name="invoiceCcEmails"
            type="email"
            maxLength={200}
            defaultValue={row.email}
            aria-label={`Extra invoice email ${index + 1}`}
            placeholder="accounts@company.com"
            className="w-full max-w-sm rounded-lg border border-ink-700 bg-ink-900 px-3 py-2 text-sm text-white placeholder:text-ink-600"
          />
          <button
            type="button"
            onClick={() => setRows((current) => current.filter((other) => other.key !== row.key))}
            className="text-xs text-ink-400 hover:underline"
          >
            Remove
          </button>
        </div>
      ))}
      {rows.length < MAX_ACCOUNT_INVOICE_EMAILS && (
        <button
          type="button"
          onClick={() => {
            const key = nextKey.current++;
            setRows((current) => [...current, { key, email: "" }]);
          }}
          className="mt-2 text-xs font-medium text-accent-300 hover:underline"
        >
          + Add {rows.length === 0 ? "an" : "another"} email
        </button>
      )}
    </fieldset>
  );
}
