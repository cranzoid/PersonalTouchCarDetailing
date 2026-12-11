"use client";

import { useState } from "react";
import { HelcimCheckoutButton } from "@/components/helcim-checkout";
import { confirmGiftCardPaymentAction, startGiftCardPurchaseAction } from "./actions";

const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-400";
const input = `min-h-11 w-full rounded-xl border border-ink-600 bg-ink-950 px-3 py-2 text-base text-white ${focusRing}`;

function dollars(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-CA", { maximumFractionDigits: 0 })}`;
}

/**
 * Buying a gift card: how much, who it is for, when it arrives, then Helcim's
 * card form. The server decides whether the amount is allowed and charges
 * exactly that; nothing here is trusted beyond saying what was chosen.
 */
export function GiftCardPurchaseForm({
  presetCents,
  minCents,
  maxCents,
  today,
  latest,
  terms,
}: {
  presetCents: number[];
  minCents: number;
  maxCents: number;
  /** YYYY-MM-DD in the shop's timezone. */
  today: string;
  latest: string;
  terms: string[];
}) {
  const [preset, setPreset] = useState<number | "custom">(presetCents[1] ?? presetCents[0]);
  const [custom, setCustom] = useState("");
  const [mode, setMode] = useState<"email" | "self">("email");
  const [recipientName, setRecipientName] = useState("");
  const [recipientEmail, setRecipientEmail] = useState("");
  const [when, setWhen] = useState<"now" | "later">("now");
  const [deliverOn, setDeliverOn] = useState("");
  const [message, setMessage] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [consent, setConsent] = useState(false);
  const [done, setDone] = useState(false);

  const customCents = Math.round(Number(custom || 0)) * 100;
  const amountCents = preset === "custom" ? customCents : preset;
  const amountOk = Number.isInteger(amountCents) && amountCents >= minCents && amountCents <= maxCents;
  const emailLike = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());
  const ready =
    amountOk &&
    accepted &&
    firstName.trim() &&
    emailLike(email) &&
    recipientName.trim() &&
    (mode === "self" || emailLike(recipientEmail)) &&
    (mode === "self" || when === "now" || Boolean(deliverOn));

  function payload() {
    return {
      amountCents,
      purchaser: { firstName, lastName, email, phone: phone || null },
      recipient: { name: recipientName, email: mode === "email" ? recipientEmail : null },
      message: message || null,
      deliverOn: mode === "email" && when === "later" ? deliverOn : null,
      termsAccepted: accepted,
      marketingConsent: consent,
    };
  }

  if (done) {
    const scheduled = mode === "email" && when === "later" && deliverOn;
    return (
      <div role="status" className="rounded-[2rem] border border-emerald-500/30 bg-emerald-950/25 p-8 text-emerald-100">
        <p className="font-display text-3xl text-white">Thank you!</p>
        <p className="mt-3 text-lg">
          Your {dollars(amountCents)} gift card for {recipientName} is paid.{" "}
          {mode === "self"
            ? `We've emailed it to ${email}, ready to print or forward.`
            : scheduled
              ? `We'll email it to ${recipientEmail} on the morning of ${new Date(`${deliverOn}T12:00:00`).toLocaleDateString("en-CA", { weekday: "long", month: "long", day: "numeric" })}.`
              : `We've emailed it to ${recipientEmail}.`}
        </p>
        <p className="mt-3 text-sm text-emerald-200/80">A receipt is on its way to {email}.</p>
      </div>
    );
  }

  const choice = (active: boolean) =>
    `min-h-12 rounded-xl border px-4 py-2 text-base font-semibold ${focusRing} ${
      active ? "border-accent-400 bg-accent-400 text-ink-950" : "border-ink-600 text-white hover:border-accent-400"
    }`;

  return (
    <div className="space-y-8">
      <fieldset>
        <legend className="text-sm font-semibold uppercase tracking-[0.16em] text-accent-300">1. Amount</legend>
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
          {presetCents.map((cents) => (
            <button key={cents} type="button" className={choice(preset === cents)} aria-pressed={preset === cents} onClick={() => setPreset(cents)}>
              {dollars(cents)}
            </button>
          ))}
          <button type="button" className={choice(preset === "custom")} aria-pressed={preset === "custom"} onClick={() => setPreset("custom")}>
            Other
          </button>
        </div>
        {preset === "custom" && (
          <label className="mt-3 block max-w-xs text-sm text-ink-300">
            Amount ({dollars(minCents)} to {dollars(maxCents)})
            <span className="relative mt-1 block">
              <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-400">$</span>
              <input
                className={`${input} pl-7`}
                inputMode="numeric"
                value={custom}
                onChange={(e) => setCustom(e.target.value.replace(/\D/g, "").slice(0, 5))}
                placeholder="75"
              />
            </span>
            {custom && !amountOk && (
              <span className="mt-1 block text-xs text-red-300">Choose a whole-dollar amount from {dollars(minCents)} to {dollars(maxCents)}.</span>
            )}
          </label>
        )}
      </fieldset>

      <fieldset>
        <legend className="text-sm font-semibold uppercase tracking-[0.16em] text-accent-300">2. Who is it for?</legend>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <button type="button" className={choice(mode === "email")} aria-pressed={mode === "email"} onClick={() => setMode("email")}>
            Email it to them
          </button>
          <button type="button" className={choice(mode === "self")} aria-pressed={mode === "self"} onClick={() => setMode("self")}>
            Send it to me to give
          </button>
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <label className="text-sm text-ink-300">
            Their name
            <input className={`${input} mt-1`} value={recipientName} onChange={(e) => setRecipientName(e.target.value)} maxLength={120} />
          </label>
          {mode === "email" && (
            <label className="text-sm text-ink-300">
              Their email
              <input className={`${input} mt-1`} type="email" value={recipientEmail} onChange={(e) => setRecipientEmail(e.target.value)} autoComplete="off" />
            </label>
          )}
        </div>
        {mode === "email" && (
          <div className="mt-4">
            <p className="text-sm text-ink-300">When should it arrive?</p>
            <div className="mt-2 flex flex-wrap gap-3">
              <label className="flex min-h-11 items-center gap-2 text-sm text-white">
                <input type="radio" name="when" className="h-4 w-4 accent-[#e0a93b]" checked={when === "now"} onChange={() => setWhen("now")} />
                Right away
              </label>
              <label className="flex min-h-11 items-center gap-2 text-sm text-white">
                <input type="radio" name="when" className="h-4 w-4 accent-[#e0a93b]" checked={when === "later"} onChange={() => setWhen("later")} />
                On a date I choose
              </label>
              {when === "later" && (
                <input
                  type="date"
                  className={`${input} w-auto`}
                  min={today}
                  max={latest}
                  value={deliverOn}
                  onChange={(e) => setDeliverOn(e.target.value)}
                  aria-label="Delivery date"
                />
              )}
            </div>
            {when === "later" && <p className="mt-1 text-xs text-ink-500">It arrives in the morning on that day.</p>}
          </div>
        )}
        <label className="mt-4 block text-sm text-ink-300">
          Personal message (optional)
          <textarea
            className={`${input} mt-1 min-h-24`}
            value={message}
            onChange={(e) => setMessage(e.target.value.slice(0, 500))}
            placeholder="Merry Christmas! Treat the car to something nice."
          />
        </label>
      </fieldset>

      <fieldset>
        <legend className="text-sm font-semibold uppercase tracking-[0.16em] text-accent-300">3. Your details</legend>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className="text-sm text-ink-300">
            First name
            <input className={`${input} mt-1`} value={firstName} onChange={(e) => setFirstName(e.target.value)} autoComplete="given-name" />
          </label>
          <label className="text-sm text-ink-300">
            Last name
            <input className={`${input} mt-1`} value={lastName} onChange={(e) => setLastName(e.target.value)} autoComplete="family-name" />
          </label>
          <label className="text-sm text-ink-300">
            Your email (for the receipt)
            <input className={`${input} mt-1`} type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
          </label>
          <label className="text-sm text-ink-300">
            Phone (optional)
            <input className={`${input} mt-1`} type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} autoComplete="tel" />
          </label>
        </div>
      </fieldset>

      <div className="rounded-2xl border border-ink-700 bg-ink-950/50 p-5">
        <p className="text-sm font-semibold text-white">Gift card terms</p>
        <ul className="mt-2 space-y-1 text-sm text-ink-300">
          {terms.map((t) => (
            <li key={t} className="flex gap-2"><span aria-hidden="true" className="text-accent-300">•</span>{t}</li>
          ))}
        </ul>
        <label className="mt-4 flex items-start gap-3 text-sm text-white">
          <input type="checkbox" className="mt-0.5 h-5 w-5 accent-[#e0a93b]" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
          I agree to the gift card terms.
        </label>
        <label className="mt-3 flex items-start gap-3 text-sm text-ink-300">
          <input type="checkbox" className="mt-0.5 h-5 w-5 accent-[#e0a93b]" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
          Send me occasional offers by email. You can unsubscribe any time.
        </label>
      </div>

      <div>
        <HelcimCheckoutButton
          label={amountOk ? `Pay ${dollars(amountCents)}` : "Choose an amount"}
          disabled={!ready}
          start={() => startGiftCardPurchaseAction(payload())}
          confirm={confirmGiftCardPaymentAction}
          successMessage="Payment received — thank you!"
          onSuccess={() => setDone(true)}
        />
        {!ready && <p className="mt-2 text-center text-xs text-ink-500">Fill in the details above and agree to the terms to continue.</p>}
      </div>
    </div>
  );
}
