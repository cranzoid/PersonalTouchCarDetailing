"use client";

import { useState } from "react";
import { checkGiftCardBalanceAction, type BalanceResult } from "../actions";

const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-400";

function money(cents: number): string {
  return new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" }).format(cents / 100);
}

export function BalanceForm() {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<BalanceResult | null>(null);

  async function check(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setResult(null);
    setResult(await checkGiftCardBalanceAction(code));
    setBusy(false);
  }

  return (
    <form onSubmit={check}>
      <label className="block text-sm text-ink-300">
        Gift card code
        <input
          className={`mt-1 min-h-12 w-full rounded-xl border border-ink-600 bg-ink-950 px-3 py-2 font-mono text-lg uppercase tracking-wider text-white ${focusRing}`}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          placeholder="XXXX-XXXX-XXXX-XXXX"
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      <button
        type="submit"
        disabled={busy || code.replace(/[\s-]/g, "").length < 16}
        className={`mt-4 min-h-11 w-full rounded-xl bg-accent-400 px-4 py-3 text-base font-semibold text-ink-950 hover:bg-accent-300 disabled:opacity-40 ${focusRing}`}
      >
        {busy ? "Checking…" : "Check balance"}
      </button>
      {result?.ok && (
        <p role="status" className="mt-5 rounded-xl border border-emerald-500/30 bg-emerald-950/30 p-4 text-emerald-100">
          <span className="block text-3xl font-black text-white">{money(result.balanceCents)}</span>
          {result.balanceCents === result.initialCents
            ? "Unused — the full value is available."
            : `left of ${money(result.initialCents)}.`}
        </p>
      )}
      {result && !result.ok && (
        <p role="alert" className="mt-5 rounded-xl border border-red-400/30 bg-red-950/30 p-4 text-sm text-red-300">{result.error}</p>
      )}
    </form>
  );
}
