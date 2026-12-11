"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { formatCents } from "@/lib/money";
import { applyGiftCardToInvoiceAction, checkGiftCardAction } from "../../gift-cards/actions";

function newKey(): string {
  return `giftcard_${globalThis.crypto.randomUUID()}`;
}

/**
 * Paying an invoice from a gift card at the counter: type the code, see what
 * it holds, apply it. A gift card is taxed like a card, so it pays against the
 * balance with tax on — the figure shown here.
 */
export function GiftCardRedeem({
  invoiceId,
  balanceCents,
  currency,
  disabled,
}: {
  invoiceId: string;
  balanceCents: number;
  currency: string;
  disabled?: boolean;
}) {
  const router = useRouter();
  const [code, setCode] = useState("");
  const [card, setCard] = useState<{ maskedCode: string; balanceCents: number; recipientName: string } | null>(null);
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [key, setKey] = useState(newKey);

  const input = "rounded-lg border border-ink-600 bg-ink-950 px-3 py-2 text-sm text-white";

  async function check() {
    setBusy(true);
    setError(null);
    setNotice(null);
    const res = await checkGiftCardAction(code);
    setBusy(false);
    if (!res.ok) {
      setCard(null);
      setError(res.error);
      return;
    }
    setCard(res);
    setAmount((Math.min(res.balanceCents, balanceCents) / 100).toFixed(2));
  }

  async function apply() {
    const cents = Math.round(Number(amount) * 100);
    if (!cents || cents <= 0) {
      setError("Enter an amount to apply");
      return;
    }
    setBusy(true);
    setError(null);
    const res = await applyGiftCardToInvoiceAction({ invoiceId, code, amountCents: cents, idempotencyKey: key });
    setBusy(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setNotice(
      `Applied ${formatCents(res.amountCents, currency)} from the gift card. ${formatCents(res.cardBalanceCents, currency)} left on the card.`,
    );
    setCard(null);
    setCode("");
    setAmount("");
    setKey(newKey());
    router.refresh();
  }

  return (
    <div className="border-t border-ink-800 pt-5">
      <p className="text-sm font-medium text-white">Pay with a gift card</p>
      <p className="mt-1 text-xs text-ink-500">
        Type the code from the customer&apos;s gift card email. The card pays toward the {formatCents(balanceCents, currency)} owing;
        anything left over is taken another way.
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <label className="block text-xs text-ink-400">
          Gift card code
          <input
            className={`${input} mt-1 block w-60 font-mono uppercase`}
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
              setCard(null);
            }}
            placeholder="XXXX-XXXX-XXXX-XXXX"
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <button
          type="button"
          onClick={() => void check()}
          disabled={busy || disabled || code.trim().length < 16}
          className="rounded-lg border border-ink-600 px-4 py-2 text-sm font-medium text-ink-200 hover:bg-ink-800 disabled:opacity-40"
        >
          Check balance
        </button>
      </div>
      {card && (
        <div className="mt-3 rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-3">
          <p className="text-sm text-ink-200">
            Gift card {card.maskedCode} for {card.recipientName}:{" "}
            <strong className="text-white">{formatCents(card.balanceCents, currency)}</strong> available.
          </p>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <label className="block text-xs text-ink-400">
              Amount to apply
              <input
                type="number"
                min="0"
                step="0.01"
                className={`${input} mt-1 block w-32`}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </label>
            <button
              type="button"
              onClick={() => void apply()}
              disabled={busy || disabled}
              className="rounded-lg bg-accent-400 px-4 py-2 text-sm font-semibold text-ink-950 hover:bg-accent-300 disabled:opacity-40"
            >
              Apply gift card
            </button>
          </div>
        </div>
      )}
      {notice && <p role="status" className="mt-3 text-sm text-emerald-300">{notice}</p>}
      {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
    </div>
  );
}
