import Image from "next/image";
import Link from "next/link";
import type { ReactNode } from "react";
import { asc } from "drizzle-orm";
import { Container, ButtonLink } from "@/components/ui";
import { AttributionCapture } from "@/components/attribution";
import { MetaPixel } from "@/components/meta-pixel";
import { GoogleTag } from "@/components/google-tag";
import { SeoClickTracking } from "@/components/seo-click-tracking";
import { StructuredData } from "@/components/structured-data";
import { ServicesMenu } from "@/components/site-nav";
import { db, schema } from "@/db";
import { hasPublishedResults } from "@/lib/results";
import { getAccountSession } from "@/lib/accounts/session";
import { getPublicSettings } from "@/lib/settings";
import { absoluteUrl, BUSINESS_ENTITY_ID, PUBLIC_SITE_URL, WEBSITE_ENTITY_ID } from "@/lib/seo";

// Public pages read business settings and service data from PostgreSQL. Render
// them at request time so production builds do not depend on an initialized DB.
export const dynamic = "force-dynamic";

// Results is conditional: it only earns a place in the navigation once a case
// study is actually published. See src/lib/results.ts.
const PRIMARY_NAV = [
  { href: "/services", label: "Services" },
  { href: "/winter", label: "Winter" },
  { href: "/gift-cards", label: "Gift Cards" },
  { href: "/results", label: "Results" },
  { href: "/blog", label: "Blog" },
  { href: "/fleet", label: "Commercial" },
  { href: "/about", label: "About" },
  { href: "/contact", label: "Contact" },
];

// The account link is added in the layout, where the visitor's session is known.
const SECONDARY_NAV = [
  { href: "/reviews", label: "Reviews" },
  { href: "/faq", label: "FAQ" },
];

// The Services menu is two groups behind one overview link. Detailing and
// ceramic are different purchases — a cabin clean and a multi-year coating —
// and a flat list of five asked the visitor to sort that out themselves. The
// ceramic group names the two products (#25), never the coating packages: a
// customer chooses between coating and protection here and picks Crystal, Pro
// or Max on the coating page.
const SERVICE_NAV_OVERVIEW = {
  href: "/services",
  label: "All services",
  detail: "Compare the complete menu",
};

const SERVICE_NAV_GROUPS = [
  {
    label: "Detailing",
    items: [
      { href: "/services/complete-detail-engine", label: "Ultimate Detail", detail: "Inside, out and engine bay" },
      { href: "/services/the-works", label: "Signature Detail", detail: "Full interior and exterior detail" },
      { href: "/services/interior-detail", label: "Interior Detail", detail: "Complete cabin detail" },
      { href: "/services/wash-interior-refresh", label: "Wash & Interior Refresh", detail: "Our maintenance combo" },
      { href: "/services/basic-car-wash", label: "Basic Car Wash", detail: "Hand wash, dry and mats" },
    ],
  },
  {
    label: "Ceramic Coating",
    items: [
      { href: "/services/ceramic-coating", label: "Ceramic Coating", detail: "Crystal, Pro and Max packages" },
      { href: "/services/ceramic-protection", label: "Ceramic Protection", detail: "A single layer of protection" },
    ],
  },
];

function BrandLogo({ footer = false }: { footer?: boolean }) {
  return (
    <Image
      src="/brand/personal-touch-logo.png"
      alt=""
      width={948}
      height={1074}
      sizes={footer ? "128px" : "64px"}
      className={footer ? "h-32 w-auto" : "h-14 w-auto sm:h-16"}
      priority={!footer}
    />
  );
}

export default async function PublicLayout({ children }: { children: ReactNode }) {
  const [settings, hours, resultsPublished, accountSession] = await Promise.all([
    getPublicSettings(),
    db().select().from(schema.businessHours).orderBy(asc(schema.businessHours.weekday)),
    hasPublishedResults(),
    // A failed session lookup must not take every public page down with it:
    // the visitor simply sees "Sign in", and /account sorts out the rest.
    getAccountSession().catch(() => null),
  ]);
  const accountLabel = accountSession ? "My account" : "Sign in";
  const primaryNav = PRIMARY_NAV.filter((item) => item.href !== "/results" || resultsPublished);
  const digits = settings.phone.replace(/\D/g, "");
  const telephone = digits.length === 10 ? `+1${digits}` : settings.phone;
  const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const businessSchema = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebSite",
        "@id": WEBSITE_ENTITY_ID,
        url: PUBLIC_SITE_URL,
        name: settings.businessName,
        inLanguage: "en-CA",
        publisher: { "@id": BUSINESS_ENTITY_ID },
      },
      {
        "@type": ["AutoWash", "LocalBusiness", "Organization"],
        "@id": BUSINESS_ENTITY_ID,
        name: settings.businessName,
        url: PUBLIC_SITE_URL,
        logo: absoluteUrl("/brand/personal-touch-logo.png"),
        image: [absoluteUrl("/og.png"), absoluteUrl("/images/detailing-studio-hero.png")],
        telephone,
        email: settings.email,
        priceRange: "$$",
        currenciesAccepted: settings.currency,
        address: {
          "@type": "PostalAddress",
          streetAddress: settings.addressLine1,
          addressLocality: settings.city,
          addressRegion: settings.province,
          postalCode: settings.postalCode,
          addressCountry: "CA",
        },
        areaServed: { "@type": "City", name: "Hamilton" },
        openingHoursSpecification: hours
          .filter((row) => !row.closed && row.open && row.close)
          .map((row) => ({
            "@type": "OpeningHoursSpecification",
            dayOfWeek: dayNames[row.weekday],
            opens: row.open,
            closes: row.close,
          })),
      },
    ],
  };
  return (
    <div className="flex min-h-screen flex-col bg-ink-950">
      <StructuredData data={businessSchema} />
      <AttributionCapture />
      <MetaPixel />
      <GoogleTag ga4MeasurementId={process.env.GA4_MEASUREMENT_ID} />
      <SeoClickTracking />
      <header className="sticky top-0 z-50 border-b border-[#D8D1C4] bg-[#F8F5EE]/95 shadow-[0_8px_30px_rgba(3,15,27,0.1)] backdrop-blur-xl">
        <Container className="flex h-20 items-center justify-between gap-6">
          <Link href="/" aria-label="Personal Touch Car Detailing home" className="shrink-0 rounded-lg">
            <BrandLogo />
          </Link>

          <nav aria-label="Primary navigation" className="hidden items-center gap-1 lg:flex">
            <ServicesMenu overview={SERVICE_NAV_OVERVIEW} groups={SERVICE_NAV_GROUPS} />
            {primaryNav.filter((item) => item.href !== "/services").map((item) => (
              <Link
                key={item.href}
                href={item.href}
                className="rounded-lg px-3 py-2 text-[0.94rem] font-medium text-[#536477] transition-colors hover:bg-[#0B2A4A]/6 hover:text-[#0B2A4A]"
              >
                {item.label}
              </Link>
            ))}
          </nav>

          <div className="ml-auto flex items-center gap-2">
            <Link
              href="/account"
              className="hidden min-h-11 items-center rounded-lg px-3 py-2 text-[0.94rem] font-medium text-[#536477] transition-colors hover:bg-[#0B2A4A]/6 hover:text-[#0B2A4A] sm:inline-flex"
            >
              {accountLabel}
            </Link>
            <ButtonLink href="/book" className="hidden sm:inline-flex">Book Now</ButtonLink>

            <details className="group relative lg:hidden">
              <summary className="flex size-11 cursor-pointer list-none items-center justify-center rounded-xl border border-[#0B2A4A]/20 text-[#0B2A4A] transition-colors hover:border-accent-500 hover:text-accent-600" aria-label="Open navigation menu">
                <span className="sr-only">Menu</span>
                <span aria-hidden="true" className="relative h-4 w-5">
                  <span className="absolute left-0 top-0 h-px w-5 bg-current transition-transform group-open:translate-y-[7px] group-open:rotate-45" />
                  <span className="absolute left-0 top-[7px] h-px w-5 bg-current group-open:opacity-0" />
                  <span className="absolute left-0 top-[14px] h-px w-5 bg-current transition-transform group-open:-translate-y-[7px] group-open:-rotate-45" />
                </span>
              </summary>
              <div className="absolute right-0 top-14 w-[min(22rem,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-white/10 bg-ink-900 p-3 shadow-2xl shadow-black/40">
                <nav aria-label="Mobile navigation" className="grid">
                  <details className="group rounded-xl">
                    <summary className="flex cursor-pointer list-none items-center justify-between rounded-xl px-4 py-3 text-[0.95rem] font-medium text-ink-200 transition-colors hover:bg-white/5 hover:text-accent-300">
                      Services <span aria-hidden="true" className="text-xs transition group-open:rotate-180">▾</span>
                    </summary>
                    <div className="mb-2 ml-3 border-l border-white/10 pl-2">
                      <Link href={SERVICE_NAV_OVERVIEW.href} className="block rounded-lg px-3 py-2 text-sm text-ink-300 hover:bg-white/5 hover:text-accent-300">
                        {SERVICE_NAV_OVERVIEW.label}
                      </Link>
                      {SERVICE_NAV_GROUPS.map((group) => (
                        <div key={group.label} className="mt-1">
                          <p className="px-3 pb-1 pt-2 text-[0.68rem] font-semibold uppercase tracking-[0.16em] text-ink-500">
                            {group.label}
                          </p>
                          {group.items.map((item) => (
                            <Link key={item.href} href={item.href} className="block rounded-lg px-3 py-2 text-sm text-ink-300 hover:bg-white/5 hover:text-accent-300">
                              {item.label}
                            </Link>
                          ))}
                        </div>
                      ))}
                    </div>
                  </details>
                  {[
                    ...primaryNav.filter((item) => item.href !== "/services"),
                    ...SECONDARY_NAV,
                    { href: "/account", label: accountLabel },
                  ].map((item) => (
                    <Link
                      key={item.href}
                      href={item.href}
                      className="rounded-xl px-4 py-3 text-[0.95rem] font-medium text-ink-200 transition-colors hover:bg-white/5 hover:text-accent-300"
                    >
                      {item.label}
                    </Link>
                  ))}
                </nav>
                <div className="mt-2 grid gap-2 border-t border-white/10 pt-3 sm:hidden">
                  <ButtonLink href="/book">Book an Appointment</ButtonLink>
                  <ButtonLink href="/quote" variant="outline">Request a Quote</ButtonLink>
                </div>
              </div>
            </details>
          </div>
        </Container>
      </header>

      <main className="flex-1">{children}</main>

      <footer className="border-t border-[#D8D1C4] bg-[#F2EDE3]">
        <Container className="py-16 sm:py-20">
          <div className="grid gap-12 lg:grid-cols-[1.35fr_0.8fr_0.8fr_1fr]">
            <div className="max-w-sm">
              <Link href="/" aria-label="Personal Touch Car Detailing home" className="inline-flex rounded-lg">
                <BrandLogo footer />
              </Link>
              <p className="mt-5 text-sm leading-6 text-[#5C6876]">
                Professional vehicle care for drivers and commercial clients in {settings.city}, {settings.province}.
              </p>
              <div className="mt-6 h-px w-24 bg-accent-400/70" />
            </div>

            <div>
              <p className="mb-4 text-xs font-semibold uppercase tracking-[0.2em] text-[#0B2A4A]">Explore</p>
              <ul className="space-y-3 text-sm text-[#5C6876]">
                {primaryNav.map((item) => (
                  <li key={item.href}><Link href={item.href} className="transition-colors hover:text-accent-600">{item.label}</Link></li>
                ))}
              </ul>
            </div>

            <div>
              <p className="mb-4 text-xs font-semibold uppercase tracking-[0.2em] text-[#0B2A4A]">Client care</p>
              <ul className="space-y-3 text-sm text-[#5C6876]">
                <li><Link href="/book" className="transition-colors hover:text-accent-600">Book online</Link></li>
                <li><Link href="/quote" className="transition-colors hover:text-accent-600">Request a quote</Link></li>
                <li><Link href="/offers/ceramic-coating" className="transition-colors hover:text-accent-600">Ceramic coating offer</Link></li>
                <li><Link href="/gift-cards" className="transition-colors hover:text-accent-600">Gift cards</Link></li>
                <li><Link href="/gallery" className="transition-colors hover:text-accent-600">Photo gallery</Link></li>
                <li><Link href="/portal" className="transition-colors hover:text-accent-600">Customer access</Link></li>
                <li><Link href="/reviews" className="transition-colors hover:text-accent-600">Customer reviews</Link></li>
                <li><Link href="/faq" className="transition-colors hover:text-accent-600">Questions &amp; answers</Link></li>
              </ul>
            </div>

            <div>
              <p className="mb-4 text-xs font-semibold uppercase tracking-[0.2em] text-[#0B2A4A]">Contact</p>
              <address className="space-y-3 text-sm not-italic leading-6 text-[#5C6876]">
                <p>{settings.addressLine1}<br />{settings.city}, {settings.province} {settings.postalCode}</p>
                {settings.phone && <p><a href={`tel:${settings.phone}`} className="transition-colors hover:text-accent-600">{settings.phone}</a></p>}
                {settings.email && <p className="break-all"><a href={`mailto:${settings.email}`} className="transition-colors hover:text-accent-600">{settings.email}</a></p>}
              </address>
            </div>
          </div>

          <div className="mt-14 flex flex-col gap-4 border-t border-[#D8D1C4] pt-7 text-xs text-[#6B7280] sm:flex-row sm:items-center sm:justify-between">
            <p>© {new Date().getFullYear()} {settings.businessName}. All rights reserved.</p>
            <div className="flex flex-wrap gap-x-5 gap-y-2">
              <Link href="/policies/privacy" className="hover:text-[#0B2A4A]">Privacy</Link>
              <Link href="/policies/cancellation" className="hover:text-[#0B2A4A]">Cancellation</Link>
              <Link href="/policies/terms" className="hover:text-[#0B2A4A]">Service terms</Link>
            </div>
          </div>
        </Container>
      </footer>
    </div>
  );
}
