"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { payInvoiceWithGiftCardAction } from "./actions";

const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-400";

function money(cents: number): string {
  return new Intl.NumberFormat("en-CA", { style: "currency", currency: "CAD" }).format(cents / 100);
}

/**
 * "Have a gift card?" on the invoice page. Uses as much of the card as the
 * invoice needs; whatever is still owing can then be paid by card below it.
 */
export function GiftCardPay({ token }: { token: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [key, setKey] = useState(() => `giftcard_${globalThis.crypto.randomUUID()}`);

  async function apply(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const res = await payInvoiceWithGiftCardAction(token, code, key);
    setBusy(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setNotice(
      `${money(res.amountCents)} paid from your gift card.` +
        (res.cardBalanceCents > 0 ? ` ${money(res.cardBalanceCents)} is still on the card for next time.` : "") +
        (res.invoiceBalanceCents > 0 ? ` ${money(res.invoiceBalanceCents)} is left to pay.` : " This invoice is now paid in full — thank you!"),
    );
    setCode("");
    setKey(`giftcard_${globalThis.crypto.randomUUID()}`);
    router.refresh();
  }

  return (
    <div className="mb-5 border-b border-white/10 pb-5">
      {notice && (
        <p role="status" className="mb-3 rounded-xl border border-emerald-500/30 bg-emerald-950/30 p-3 text-sm text-emerald-200">{notice}</p>
      )}
      {!open ? (
        <button type="button" onClick={() => setOpen(true)} className={`text-sm font-medium text-accent-300 underline-offset-4 hover:underline ${focusRing}`}>
          Have a gift card? Use it here
        </button>
      ) : (
        <form onSubmit={apply}>
          <label className="block text-sm text-ink-300">
            Gift card code
            <input
              className={`mt-1 min-h-11 w-full rounded-xl border border-ink-600 bg-ink-950 px-3 py-2 font-mono uppercase tracking-wider text-white ${focusRing}`}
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
            className={`mt-3 min-h-11 w-full rounded-xl border border-accent-400 px-4 py-2.5 text-sm font-semibold text-accent-300 hover:bg-accent-400/10 disabled:opacity-40 ${focusRing}`}
          >
            {busy ? "Applying…" : "Apply gift card"}
          </button>
          {error && (
            <p role="alert" className="mt-3 rounded-xl border border-red-400/30 bg-red-950/30 p-3 text-sm text-red-300">{error}</p>
          )}
        </form>
      )}
    </div>
  );
}
