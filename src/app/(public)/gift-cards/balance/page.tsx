import Link from "next/link";
import type { Metadata } from "next";
import { Container } from "@/components/ui";
import { BalanceForm } from "./balance-form";

export const metadata: Metadata = {
  title: "Check a Gift Card Balance",
  description: "Check what is left on a Personal Touch Car Detailing gift card.",
  alternates: { canonical: "/gift-cards/balance" },
};

export default function GiftCardBalancePage() {
  return (
    <Container className="max-w-xl py-14 sm:py-20">
      <p className="text-xs font-semibold uppercase tracking-[0.24em] text-accent-300">Gift cards</p>
      <h1 className="mt-3 font-display text-4xl tracking-[-0.02em] text-white sm:text-5xl">Check a balance</h1>
      <p className="mt-3 text-ink-300">Enter the code from your gift card email.</p>
      <div className="mt-8 rounded-[2rem] border border-ink-700 bg-ink-900/60 p-6 sm:p-8">
        <BalanceForm />
      </div>
      <p className="mt-6 text-sm text-ink-400">
        Ready to use it? <Link href="/book" className="text-accent-300 underline-offset-4 hover:underline">Book a service</Link> and
        give us the code when you pay. Looking for a gift?{" "}
        <Link href="/gift-cards" className="text-accent-300 underline-offset-4 hover:underline">Buy a gift card</Link>.
      </p>
    </Container>
  );
}
