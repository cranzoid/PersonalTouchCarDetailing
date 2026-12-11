"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { formatCents } from "@/lib/money";
import { adjustGiftCardAction, resendGiftCardAction, revealGiftCardCodeAction, voidGiftCardAction } from "../actions";

const input = "rounded-lg border border-ink-600 bg-ink-950 px-3 py-2 text-sm text-white";
const secondary = "rounded-lg border border-ink-600 px-4 py-2 text-sm font-medium text-ink-200 hover:bg-ink-800 disabled:opacity-40";
const primary = "rounded-lg bg-accent-400 px-4 py-2 text-sm font-semibold text-ink-950 hover:bg-accent-300 disabled:opacity-40";

export function GiftCardControls({
  giftCardId,
  status,
  balanceCents,
  currency,
  sendTo,
}: {
  giftCardId: string;
  status: string;
  balanceCents: number;
  currency: string;
  /** Where a plain resend goes: the recipient, or the buyer for an in-person gift. */
  sendTo: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [resendTo, setResendTo] = useState("");
  const [adjustAmount, setAdjustAmount] = useState("");
  const [adjustReason, setAdjustReason] = useState("");
  const [voidReason, setVoidReason] = useState("");
  const [showVoid, setShowVoid] = useState(false);

  async function run(fn: () => Promise<{ ok: true } | { ok: false; error: string }>, done: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    const res = await fn();
    setBusy(false);
    if (!res.ok) {
      setError(res.error);
      return false;
    }
    setNotice(done);
    router.refresh();
    return true;
  }

  const active = status === "active";

  return (
    <section className="mt-8 space-y-6 rounded-xl border border-ink-800 p-5">
      <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-400">Actions</h2>

      <div>
        <p className="text-sm font-medium text-white">Gift card code</p>
        {code ? (
          <p className="mt-2 font-mono text-lg tracking-wider text-white">{code}</p>
        ) : (
          <button
            type="button"
            className={`${secondary} mt-2`}
            disabled={busy}
            onClick={async () => {
              const res = await revealGiftCardCodeAction(giftCardId);
              if (res.ok) setCode(res.code);
              else setError(res.error);
            }}
          >
            Show the full code
          </button>
        )}
        <p className="mt-1 text-xs text-ink-500">Anyone with the code can spend the card. Viewing it is logged.</p>
      </div>

      {active && (
        <div className="border-t border-ink-800 pt-5">
          <p className="text-sm font-medium text-white">Resend the gift card email</p>
          <p className="mt-1 text-xs text-ink-500">Goes to {sendTo} unless you type another address.</p>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <input className={`${input} w-72`} type="email" value={resendTo} onChange={(e) => setResendTo(e.target.value)} placeholder={sendTo} />
            <button
              type="button"
              className={secondary}
              disabled={busy}
              onClick={async () => {
                if (await run(() => resendGiftCardAction({ giftCardId, to: resendTo.trim() }), `Sent to ${resendTo.trim() || sendTo}.`)) setResendTo("");
              }}
            >
              Resend
            </button>
          </div>
        </div>
      )}

      {active && (
        <div className="border-t border-ink-800 pt-5">
          <p className="text-sm font-medium text-white">Adjust the balance</p>
          <p className="mt-1 text-xs text-ink-500">
            A positive amount adds, a negative one takes off. For correcting a mistake — spending the card on a job belongs on the
            invoice. Balance now {formatCents(balanceCents, currency)}.
          </p>
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <label className="block text-xs text-ink-400">
              Amount
              <input className={`${input} mt-1 block w-32`} type="number" step="0.01" value={adjustAmount} onChange={(e) => setAdjustAmount(e.target.value)} placeholder="-10.00" />
            </label>
            <label className="block flex-1 text-xs text-ink-400">
              Reason
              <input className={`${input} mt-1 block w-full`} value={adjustReason} onChange={(e) => setAdjustReason(e.target.value)} />
            </label>
            <button
              type="button"
              className={primary}
              disabled={busy || !adjustAmount || !adjustReason.trim()}
              onClick={async () => {
                const cents = Math.round(Number(adjustAmount) * 100);
                if (await run(() => adjustGiftCardAction({ giftCardId, amountCents: cents, reason: adjustReason.trim() }), "Balance adjusted.")) {
                  setAdjustAmount("");
                  setAdjustReason("");
                }
              }}
            >
              Adjust
            </button>
          </div>
        </div>
      )}

      {status !== "void" && (
        <div className="border-t border-ink-800 pt-5">
          <p className="text-sm font-medium text-white">Void this gift card</p>
          <p className="mt-1 text-xs text-ink-500">
            The code stops working and anything left on it is written off. Use it for a card bought with a stolen credit card.
            Gift cards are not refunded — voiding returns no money to anyone.
          </p>
          {!showVoid ? (
            <button type="button" className={`${secondary} mt-3`} onClick={() => setShowVoid(true)}>Void…</button>
          ) : (
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <input className={`${input} flex-1`} value={voidReason} onChange={(e) => setVoidReason(e.target.value)} placeholder="Reason (required)" />
              <button
                type="button"
                className="rounded-lg bg-red-500 px-4 py-2 text-sm font-semibold text-white hover:bg-red-400 disabled:opacity-40"
                disabled={busy || !voidReason.trim()}
                onClick={() => void run(() => voidGiftCardAction({ giftCardId, reason: voidReason.trim() }), "Gift card voided.")}
              >
                Void gift card
              </button>
              <button type="button" className={secondary} onClick={() => setShowVoid(false)}>Cancel</button>
            </div>
          )}
        </div>
      )}

      {notice && <p role="status" className="text-sm text-emerald-300">{notice}</p>}
      {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
    </section>
  );
}
