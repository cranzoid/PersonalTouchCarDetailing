import Image from "next/image";
import Link from "next/link";
import type { Metadata } from "next";
import { ButtonLink, Container } from "@/components/ui";
import { giftCardSettings, giftCardTerms } from "@/lib/gift-cards/config";
import { getSettings } from "@/lib/settings";
import { localDateISO } from "@/lib/tz";
import { GiftCardPurchaseForm } from "./purchase-form";

export const dynamic = "force-dynamic";

const TITLE = "Car Detailing Gift Cards in Hamilton | Personal Touch Car Detailing";
const DESCRIPTION =
  "Give the gift of a clean car. Personal Touch gift cards are emailed instantly or on the day you choose, never expire, and work on any service — hand washes, detailing and ceramic coating in Hamilton.";

export const metadata: Metadata = {
  title: { absolute: TITLE },
  description: DESCRIPTION,
  alternates: { canonical: "/gift-cards" },
  openGraph: { title: TITLE, description: DESCRIPTION, url: "/gift-cards", images: [{ url: "/images/services/hand-wash.png" }] },
};

/**
 * Digital gift cards (DECISIONS #60). A card is described by its value and
 * nothing else — no tax wording anywhere on the page (owners, 2026-12-11).
 */
export default async function GiftCardsPage() {
  const settings = await getSettings();
  const config = giftCardSettings(settings);
  const terms = giftCardTerms(settings.phone);
  const tel = `tel:${settings.phone.replace(/[^\d+]/g, "")}`;

  return (
    <>
      <section className="relative overflow-hidden border-b border-ink-800 bg-gradient-to-br from-[#0B2A4A] via-ink-950 to-ink-950">
        <Container className="grid gap-10 py-14 sm:py-20 lg:grid-cols-[1.1fr_0.9fr] lg:items-center">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.24em] text-accent-300">Gift cards</p>
            <h1 className="mt-4 font-display text-[clamp(2.6rem,7vw,4.6rem)] leading-[1.02] tracking-[-0.02em] text-white">
              Give the gift of a <span className="text-accent-300">clean car</span>
            </h1>
            <p className="mt-5 max-w-xl text-lg leading-8 text-ink-300">
              A Personal Touch gift card, emailed right away or on the day you choose. Good for any service, from a hand wash to a
              full detail or ceramic coating.
            </p>
            <ul className="mt-6 flex flex-wrap gap-2 text-sm text-ink-200">
              {["Delivered by email", "Never expires", "Any service"].map((point) => (
                <li key={point} className="rounded-full border border-white/15 bg-white/[0.04] px-3 py-1.5">
                  <span aria-hidden="true" className="mr-1 text-accent-300">✓</span>
                  {point}
                </li>
              ))}
            </ul>
            <div className="mt-8 flex flex-wrap gap-3">
              {config.salesOpen && <ButtonLink href="#buy">Buy a gift card</ButtonLink>}
              <ButtonLink href="/gift-cards/balance" variant="outline">Check a balance</ButtonLink>
            </div>
          </div>
          <div className="overflow-hidden rounded-[2rem] border border-white/10 shadow-2xl shadow-black/40">
            <Image
              src="/images/services/hand-wash.png"
              alt="A car being hand washed"
              width={1450}
              height={1086}
              priority
              sizes="(min-width: 1024px) 40vw, 100vw"
              className="aspect-[4/3] w-full object-cover"
            />
          </div>
        </Container>
      </section>

      <section id="buy" aria-labelledby="buy-heading" className="py-14 sm:py-20">
        <Container className="grid gap-10 lg:grid-cols-[1.4fr_0.6fr]">
          <div className="rounded-[2rem] border border-ink-700 bg-ink-900/60 p-6 shadow-xl shadow-black/15 sm:p-8">
            <h2 id="buy-heading" className="font-display text-4xl tracking-[-0.02em] text-white">Buy a gift card</h2>
            <div className="mt-8">
              {config.salesOpen ? (
                <GiftCardPurchaseForm
                  presetCents={config.presetCents}
                  minCents={config.minCents}
                  maxCents={config.maxCents}
                  today={localDateISO(settings.timezone)}
                  latest={localDateISO(settings.timezone, 365 * 86_400_000)}
                  terms={terms}
                />
              ) : (
                <div className="rounded-2xl border border-ink-700 p-6 text-ink-300">
                  <p>Online gift card sales are paused for the moment.</p>
                  <ButtonLink href={tel} variant="outline" className="mt-4">Call {settings.phone}</ButtonLink>
                </div>
              )}
            </div>
          </div>

          <aside className="space-y-6">
            <div className="rounded-[1.5rem] border border-ink-700 bg-ink-950/60 p-6">
              <h2 className="text-xl font-bold text-white">How it works</h2>
              <ol className="mt-4 space-y-4 text-sm text-ink-300">
                <li>
                  <strong className="block text-white">1. Choose an amount</strong>
                  Pick a value and add a personal message.
                </li>
                <li>
                  <strong className="block text-white">2. We email the gift card</strong>
                  Right away, or on the morning of the day you choose — perfect for Christmas or a birthday.
                </li>
                <li>
                  <strong className="block text-white">3. They book and enjoy</strong>
                  They book any service and pay with the gift card code, at the shop or online.
                </li>
              </ol>
            </div>
            <div className="rounded-[1.5rem] border border-ink-700 bg-ink-950/60 p-6 text-sm text-ink-300">
              <h2 className="text-xl font-bold text-white">Already have one?</h2>
              <p className="mt-2">
                <Link href="/book" className="text-accent-300 underline-offset-4 hover:underline">Book your service</Link> and
                bring the code, or{" "}
                <Link href="/gift-cards/balance" className="text-accent-300 underline-offset-4 hover:underline">check your balance</Link>.
              </p>
              <p className="mt-2">
                Questions? Call <a href={tel} className="text-accent-300 underline-offset-4 hover:underline">{settings.phone}</a>.
              </p>
            </div>
          </aside>
        </Container>
      </section>
    </>
  );
}
