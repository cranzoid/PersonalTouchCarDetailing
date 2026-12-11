import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

/**
 * Conventions
 * - ids: app-generated prefixed text ids (src/lib/id.ts)
 * - money: integer cents (`*_cents`); rates: basis points (`*_bp`)
 * - enum-ish columns are text; the allowed values live in src/lib/types.ts and
 *   are enforced by Zod at boundaries and by domain state machines.
 * - timestamps are timestamptz (UTC). Business-local math happens in code.
 * - financial rows are never deleted; cancellation is a status + audit entry.
 */

const id = () => text("id").primaryKey();
const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

/* ------------------------------------------------------------------ */
/* Identity & access                                                   */
/* ------------------------------------------------------------------ */

export const staffUsers = pgTable("staff_users", {
  id: id(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  role: text("role").notNull(), // owner | manager | reception | technician | accountant
  skills: text("skills").array().notNull().default([]),
  active: boolean("active").notNull().default(true),
  /**
   * A removed login stays as a tombstone so appointments, payroll and other
   * historical rows keep their original staff attribution. Removed accounts
   * are hidden from access management and can never authenticate again.
   */
  removedAt: timestamp("removed_at", { withTimezone: true }),
  /**
   * How this person is paid — hourly | daily_fixed | monthly_fixed (PAY_TYPES).
   * Everyone starts `hourly` at a zero rate, which earns nothing, so the
   * defaults cannot invent payroll for staff whose terms nobody has entered.
   */
  payType: text("pay_type").notNull().default("hourly"),
  hourlyRateCents: integer("hourly_rate_cents").notNull().default(0),
  dailyRateCents: integer("daily_rate_cents").notNull().default(0),
  monthlySalaryCents: integer("monthly_salary_cents").notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const staffSessions = pgTable(
  "staff_sessions",
  {
    id: id(),
    tokenHash: text("token_hash").notNull().unique(),
    staffUserId: text("staff_user_id")
      .notNull()
      .references(() => staffUsers.id),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ip: text("ip"),
    userAgent: text("user_agent"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("staff_sessions_user_idx").on(t.staffUserId)],
);

/** Customer-facing tokened links (estimate view/approval, invoice pay, portal). */
export const accessTokens = pgTable(
  "access_tokens",
  {
    id: id(),
    tokenHash: text("token_hash").notNull().unique(),
    purpose: text("purpose").notNull(), // estimate_view | invoice_pay | appointment_deposit | portal | additional_work
    subjectType: text("subject_type").notNull(), // estimate | invoice | customer | additional_work_request
    subjectId: text("subject_id").notNull(),
    customerId: text("customer_id").references(() => customers.id),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("access_tokens_subject_idx").on(t.subjectType, t.subjectId)],
);

export const auditLog = pgTable(
  "audit_log",
  {
    id: id(),
    actorType: text("actor_type").notNull(), // staff | customer | system
    actorId: text("actor_id"),
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
    reason: text("reason"),
    ip: text("ip"),
    createdAt: createdAt(),
  },
  (t) => [index("audit_entity_idx").on(t.entityType, t.entityId)],
);

/** Persistent fixed-window counters used by public endpoint rate limiting. */
export const rateLimitBuckets = pgTable("rate_limit_buckets", {
  key: text("key").primaryKey(),
  count: integer("count").notNull().default(0),
  resetAt: timestamp("reset_at", { withTimezone: true }).notNull(),
  updatedAt: updatedAt(),
});

/* ------------------------------------------------------------------ */
/* CRM                                                                 */
/* ------------------------------------------------------------------ */

export const customers = pgTable(
  "customers",
  {
    id: id(),
    firstName: text("first_name").notNull(),
    lastName: text("last_name").notNull().default(""),
    email: text("email"),
    phone: text("phone"),
    preferredContact: text("preferred_contact").notNull().default("email"), // email | sms | phone
    customerType: text("customer_type").notNull().default("individual"), // individual | business
    companyName: text("company_name"),
    /**
     * Extra addresses on a business account that get every invoice and receipt,
     * beside `email`. Read at send time, never copied onto the invoice, so an
     * address removed here stops receiving. Ignored for individuals.
     */
    invoiceCcEmails: text("invoice_cc_emails").array().notNull().default([]),
    tags: text("tags").array().notNull().default([]),
    notes: text("notes"),
    marketingConsent: boolean("marketing_consent").notNull().default(false),
    marketingConsentAt: timestamp("marketing_consent_at", { withTimezone: true }),
    marketingConsentSource: text("marketing_consent_source"),
    sourceLeadId: text("source_lead_id"),
    referredByCustomerId: text("referred_by_customer_id"),
    anonymizedAt: timestamp("anonymized_at", { withTimezone: true }),
    /**
     * `phone` reduced to bare digits (see src/lib/phone.ts) so staff can find a
     * customer however the number was typed. Deliberately NON-UNIQUE: live data
     * already contains duplicates, and a unique constraint would fail the
     * migration against production. Matching on it is STAFF-SIDE ONLY — the
     * public booking path must never look a stranger up by phone number
     * (DECISIONS.md #14).
     */
    phoneNormalized: text("phone_normalized"),
    /**
     * This customer's record in Helcim's card vault, created the first time
     * they save a card (a membership). Monthly charges go to the default card
     * stored there. Unique when set: two of our customers sharing one Helcim
     * record would let one of them be billed on the other's card.
     */
    helcimCustomerCode: text("helcim_customer_code"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("customers_helcim_code_uq")
      .on(t.helcimCustomerCode)
      .where(sql`${t.helcimCustomerCode} is not null`),
    index("customers_email_idx").on(t.email),
    index("customers_phone_idx").on(t.phone),
    index("customers_phone_normalized_idx").on(t.phoneNormalized),
  ],
);

export const vehicles = pgTable(
  "vehicles",
  {
    id: id(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    year: integer("year"),
    make: text("make").notNull(),
    model: text("model").notNull(),
    trim: text("trim"),
    category: text("category").notNull(), // coupe | sedan | suv_small | suv_large | pickup | van | commercial | other
    colour: text("colour"),
    licencePlate: text("licence_plate"),
    conditionNotes: text("condition_notes"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("vehicles_customer_idx").on(t.customerId)],
);

/** Marketing attribution captured once and stored as jsonb on leads/appointments/quotes. */
export type Attribution = {
  source?: string; // google_ads | meta_ads | gbp | organic | phone | walk_in | referral | fleet | manual
  medium?: string;
  campaign?: string;
  ad?: string;
  keyword?: string;
  landingPage?: string;
  referrer?: string;
  utm?: Record<string, string>;
  gclid?: string;
  fbclid?: string;
  firstTouch?: Record<string, string>;
  lastTouch?: Record<string, string>;
  manualSource?: string;
  /** Raw ?offer= code the visitor arrived on, before it is validated. */
  offerCode?: string;
  offerCapturedAt?: string;
  /**
   * The offer once the server has resolved it against settings. Recorded on
   * leads (which have no prices, so no amount) and on appointments alongside
   * the locked discount columns.
   */
  promo?: { code: string; label: string; percentOffBp: number; at: string };
};

export const leads = pgTable(
  "leads",
  {
    id: id(),
    name: text("name").notNull(),
    email: text("email"),
    phone: text("phone"),
    message: text("message"),
    kind: text("kind").notNull().default("general"), // general | quote | booking | fleet | contact
    status: text("status").notNull().default("new"), // new | contacted | qualified | converted | completed | lost
    /**
     * The business a fleet contact represents. Only ever set for leads we
     * entered ourselves (a card collected at a shop or depot); public forms ask
     * for a person, not a company. Feeds the {{Company}} outreach placeholder.
     */
    companyName: text("company_name"),
    attribution: jsonb("attribution").$type<Attribution>(),
    convertedCustomerId: text("converted_customer_id").references(() => customers.id),
    assignedStaffId: text("assigned_staff_id").references(() => staffUsers.id),
    notes: text("notes"),
    marketingConsent: boolean("marketing_consent").notNull().default(false),
    marketingConsentAt: timestamp("marketing_consent_at", { withTimezone: true }),
    marketingConsentSource: text("marketing_consent_source"),
    anonymizedAt: timestamp("anonymized_at", { withTimezone: true }),
    /**
     * Same convention and same normalizer as `customers.phone_normalized`
     * (src/lib/phone.ts). Exists so an inbound SMS — which arrives as E.164 and
     * carries no id — can be matched back to the lead it answers. Non-unique
     * for the same reason it is non-unique on customers.
     */
    phoneNormalized: text("phone_normalized"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("leads_status_idx").on(t.status),
    index("leads_phone_normalized_idx").on(t.phoneNormalized),
  ],
);

/* ------------------------------------------------------------------ */
/* Service catalog (fully staff-configurable)                          */
/* ------------------------------------------------------------------ */

export const serviceCategories = pgTable("service_categories", {
  id: id(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  description: text("description"),
  sort: integer("sort").notNull().default(0),
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const services = pgTable(
  "services",
  {
    id: id(),
    categoryId: text("category_id")
      .notNull()
      .references(() => serviceCategories.id),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    shortDescription: text("short_description"),
    longDescription: text("long_description"),
    /** Null when price is quote-only. */
    basePriceCents: integer("base_price_cents"),
    /**
     * Optional former/list price shown with a strike-through beside the current
     * base price. It is display context only; every booking is charged from
     * `base_price_cents`, so the customer can never be billed the crossed-out
     * amount.
     */
    compareAtPriceCents: integer("compare_at_price_cents"),
    baseDurationMin: integer("base_duration_min").notNull().default(60),
    bookingMode: text("booking_mode").notNull().default("bookable"), // bookable | quote_required | inspection_required | approval_required | contact_only
    depositType: text("deposit_type").notNull().default("none"), // none | fixed | percent
    depositValue: integer("deposit_value").notNull().default(0), // cents when fixed, bp when percent
    requiredSkills: text("required_skills").array().notNull().default([]),
    photosRequiredForQuote: boolean("photos_required_for_quote").notNull().default(false),
    active: boolean("active").notNull().default(true),
    featured: boolean("featured").notNull().default(false),
    sort: integer("sort").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("services_category_idx").on(t.categoryId)],
);

export const serviceVehicleAdjustments = pgTable(
  "service_vehicle_adjustments",
  {
    id: id(),
    serviceId: text("service_id")
      .notNull()
      .references(() => services.id),
    vehicleCategory: text("vehicle_category").notNull(),
    priceDeltaCents: integer("price_delta_cents").notNull().default(0),
    durationDeltaMin: integer("duration_delta_min").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("svc_vehicle_adj_unique").on(t.serviceId, t.vehicleCategory),
  ],
);

export const addons = pgTable("addons", {
  id: id(),
  name: text("name").notNull(),
  /**
   * Stable key for deep links (`/book?service=…&addon=…`), so an ad can land a
   * visitor on a pre-configured cart without putting a database id in the URL.
   * Nullable: add-ons created before this column, and any the owner adds by
   * hand, simply have no deep link. It is NOT a customer-facing label — the
   * name is, and renaming one must never break a live ad.
   */
  slug: text("slug").unique(),
  description: text("description"),
  priceCents: integer("price_cents").notNull().default(0),
  durationMin: integer("duration_min").notNull().default(0),
  active: boolean("active").notNull().default(true),
  sort: integer("sort").notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/**
 * Vehicle-size pricing for an add-on, identical in shape and meaning to
 * `service_vehicle_adjustments`: the delta is ADDED to `addons.price_cents`
 * for that category, and absent means no adjustment.
 *
 * Exists because ceramic protection costs more on an SUV than on a sedan even
 * when it is bought as an add-on. Deliberately the same mechanism as services
 * rather than a second pricing system, so one rule — base plus category delta
 * — explains every price on the site.
 */
export const addonVehicleAdjustments = pgTable(
  "addon_vehicle_adjustments",
  {
    id: id(),
    addonId: text("addon_id")
      .notNull()
      .references(() => addons.id),
    vehicleCategory: text("vehicle_category").notNull(),
    priceDeltaCents: integer("price_delta_cents").notNull().default(0),
    durationDeltaMin: integer("duration_delta_min").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("addon_vehicle_adj_unique").on(t.addonId, t.vehicleCategory)],
);

export const serviceAddons = pgTable(
  "service_addons",
  {
    id: id(),
    serviceId: text("service_id")
      .notNull()
      .references(() => services.id),
    addonId: text("addon_id")
      .notNull()
      .references(() => addons.id),
  },
  (t) => [uniqueIndex("service_addons_unique").on(t.serviceId, t.addonId)],
);

/**
 * A discount unlocked only when both catalogue services are booked together.
 *
 * Keeping the relationship in the catalogue means the booking UI, server-side
 * price authority and future staff tools all read the same rule. If more than
 * one active offer targets the same bundled service, pricing uses the highest
 * percentage rather than stacking them.
 */
export const serviceBundleOffers = pgTable(
  "service_bundle_offers",
  {
    id: id(),
    primaryServiceId: text("primary_service_id")
      .notNull()
      .references(() => services.id),
    bundledServiceId: text("bundled_service_id")
      .notNull()
      .references(() => services.id),
    discountPercentBp: integer("discount_percent_bp").notNull(),
    label: text("label").notNull(),
    /**
     * An extra the customer may CHOOSE when this pairing is booked, priced at
     * zero. Null on offers that carry no extra. It is opt-in rather than
     * automatic, so `perkNote` carries what the customer has to do for it.
     */
    perkLabel: text("perk_label"),
    perkNote: text("perk_note"),
    active: boolean("active").notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("service_bundle_offers_pair_uq").on(t.primaryServiceId, t.bundledServiceId),
    index("service_bundle_offers_primary_idx").on(t.primaryServiceId, t.active),
  ],
);

/* ------------------------------------------------------------------ */
/* Scheduling                                                          */
/* ------------------------------------------------------------------ */

export const resources = pgTable("resources", {
  id: id(),
  name: text("name").notNull(),
  type: text("type").notNull().default("bay"), // bay | equipment
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/** Business-local times, "HH:MM". closed=true means no open/close. */
export const businessHours = pgTable(
  "business_hours",
  {
    id: id(),
    weekday: integer("weekday").notNull(), // 0=Sunday … 6=Saturday
    open: text("open"),
    close: text("close"),
    closed: boolean("closed").notNull().default(false),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("business_hours_weekday_unique").on(t.weekday)],
);

export const staffSchedules = pgTable(
  "staff_schedules",
  {
    id: id(),
    staffUserId: text("staff_user_id")
      .notNull()
      .references(() => staffUsers.id),
    weekday: integer("weekday").notNull(),
    start: text("start").notNull(), // "HH:MM" business-local
    end: text("end").notNull(),
  },
  (t) => [index("staff_schedules_user_idx").on(t.staffUserId)],
);

/** Holidays, closures, staff time-off, bay maintenance. */
export const scheduleBlocks = pgTable(
  "schedule_blocks",
  {
    id: id(),
    staffUserId: text("staff_user_id").references(() => staffUsers.id), // null = whole business
    resourceId: text("resource_id").references(() => resources.id), // null = all resources
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    reason: text("reason"),
    createdAt: createdAt(),
  },
  (t) => [index("schedule_blocks_time_idx").on(t.startsAt, t.endsAt)],
);

/**
 * A stretch of time the shop has stopped taking bookings online — a full day,
 * the rest of this afternoon. Unlike a closure (a schedule block with neither
 * bay nor staff) it only refuses NEW customer bookings: appointments already
 * inside it stand, and staff can still book into it from admin.
 */
export const bookingPauses = pgTable(
  "booking_pauses",
  {
    id: id(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    reason: text("reason"),
    createdByStaffId: text("created_by_staff_id").references(() => staffUsers.id),
    createdAt: createdAt(),
  },
  (t) => [index("booking_pauses_time_idx").on(t.startsAt, t.endsAt)],
);

export const appointments = pgTable(
  "appointments",
  {
    id: id(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    vehicleId: text("vehicle_id")
      .notNull()
      .references(() => vehicles.id),
    status: text("status").notNull().default("pending"),
    // pending | deposit_required | confirmed | arrived | rescheduled | cancelled | no_show | converted | completed
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    /** Includes setup + cleanup buffers. */
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    assignedStaffId: text("assigned_staff_id").references(() => staffUsers.id),
    resourceId: text("resource_id").references(() => resources.id),
    /** Price/duration snapshot at booking time. */
    subtotalCents: integer("subtotal_cents").notNull().default(0),
    taxCents: integer("tax_cents").notNull().default(0),
    taxRateBp: integer("tax_rate_bp").notNull().default(0),
    totalCents: integer("total_cents").notNull().default(0),
    depositRequiredCents: integer("deposit_required_cents").notNull().default(0),
    depositPaidCents: integer("deposit_paid_cents").notNull().default(0),
    /**
     * Promotional discount locked at booking. Subtracted from the subtotal
     * BEFORE tax, exactly as computeInvoiceTotals does, so this row reconciles
     * with the invoice it later produces:
     *   subtotal_cents = sum of appointment_services (always gross)
     *   tax_cents      = tax(subtotal_cents - discount_cents, tax_rate_bp)
     *   total_cents    = subtotal_cents - discount_cents + tax_cents
     * Never recalculated — additional work approved at the shop is billed at
     * full price. Deliberately stores cents, not a rate: a stored percentage
     * would invite some later code path to recompute and break that promise.
     */
    discountCents: integer("discount_cents").notNull().default(0),
    /** Offer code applied at booking, for campaign reporting and support. */
    promoCode: text("promo_code"),
    /**
     * Customer-facing label as shown at booking, snapshotted for the same
     * reason tax_label/tax_rate_bp are (DECISIONS.md #6): editing the offer
     * later must not rewrite what this customer was shown.
     */
    promoLabel: text("promo_label"),
    durationMin: integer("duration_min").notNull(),
    customerNotes: text("customer_notes"),
    internalNotes: text("internal_notes"),
    attribution: jsonb("attribution").$type<Attribution>(),
    policiesAcceptedAt: timestamp("policies_accepted_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledBy: text("cancelled_by"),
    cancellationReason: text("cancellation_reason"),
    /**
     * Why the customer did not turn up, when staff know. Separate from
     * `cancellation_reason` because a no-show is not a cancellation: nobody
     * told us anything, and "no reason recorded" is itself the useful fact on
     * a win-back list. NULL on every no-show taken before this shipped.
     */
    noShowNote: text("no_show_note"),
    jobId: text("job_id"),
    estimateId: text("estimate_id"),
    /** Stamped once the pre-appointment SMS reminder goes out — prevents duplicate sends. */
    reminderSentAt: timestamp("reminder_sent_at", { withTimezone: true }),
    /**
     * Stamped when staff re-priced the booking at the counter — the customer
     * moved up or down a package after arriving. NULL means the appointment is
     * still exactly what was booked online.
     */
    revisedAt: timestamp("revised_at", { withTimezone: true }),
    /**
     * `subtotal_cents` as first booked, kept only when a revision overwrites it.
     *
     * A revision rewrites `appointment_services` in place, so without this the
     * question "the ad sold a $175 package — what did the counter actually
     * sell?" would only be answerable from the audit log, which reporting
     * cannot practically join. NULL on every unrevised row, which is also
     * exactly what every row predating this column is.
     */
    originalSubtotalCents: integer("original_subtotal_cents"),
    /**
     * The customer booked a DATE and the shop still owes them a time.
     *
     * A ceramic coating occupies most of a working day, so the shop schedules
     * it by hand with the customer rather than selling one of a handful of
     * start times online. `starts_at` still holds that day's opening time, so
     * every "which day is this on" query and ordering keeps working — but the
     * appointment holds no bay and no staff member, is skipped by the
     * availability engine, and every surface that would print a time prints
     * "Time to be confirmed" instead. Cleared the moment staff reschedule it
     * onto a real slot. See DECISIONS.md #27.
     */
    timeToBeConfirmed: boolean("time_to_be_confirmed").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("appointments_time_idx").on(t.startsAt, t.endsAt),
    index("appointments_resource_idx").on(t.resourceId),
    index("appointments_staff_idx").on(t.assignedStaffId),
    index("appointments_customer_idx").on(t.customerId),
    index("appointments_status_idx").on(t.status),
  ],
);

/** Line-item snapshot of what was booked (services + addons). */
export const appointmentServices = pgTable(
  "appointment_services",
  {
    id: id(),
    appointmentId: text("appointment_id")
      .notNull()
      .references(() => appointments.id),
    serviceId: text("service_id").references(() => services.id),
    addonId: text("addon_id").references(() => addons.id),
    description: text("description").notNull(),
    priceCents: integer("price_cents").notNull(),
    durationMin: integer("duration_min").notNull(),
    sort: integer("sort").notNull().default(0),
  },
  (t) => [index("appointment_services_apt_idx").on(t.appointmentId)],
);

/* ------------------------------------------------------------------ */
/* Quotes & estimates                                                  */
/* ------------------------------------------------------------------ */

export const quoteRequests = pgTable(
  "quote_requests",
  {
    id: id(),
    leadId: text("lead_id").references(() => leads.id),
    customerId: text("customer_id").references(() => customers.id),
    vehicleId: text("vehicle_id").references(() => vehicles.id),
    /** Free-form vehicle info when no vehicle record exists yet. */
    vehicleInfo: jsonb("vehicle_info").$type<{
      year?: number;
      make?: string;
      model?: string;
      category?: string;
      colour?: string;
    }>(),
    requestedServiceIds: text("requested_service_ids").array().notNull().default([]),
    conditionDescription: text("condition_description"),
    status: text("status").notNull().default("new"), // new | reviewing | estimated | closed
    estimateId: text("estimate_id"),
    /**
     * When somebody last chased this request — a text or email sent from it, or
     * a call logged against it. Denormalized from quote_request_activities so
     * the list can show and sort on it without a join.
     */
    lastFollowedUpAt: timestamp("last_followed_up_at", { withTimezone: true }),
    /**
     * Start of the business-local day the next follow-up is due. Due means this
     * is at or before now; null means nothing is scheduled. Set to the day of
     * arrival for new requests, so an untouched one surfaces straight away.
     */
    nextFollowUpAt: timestamp("next_follow_up_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("quote_requests_status_idx").on(t.status),
    index("quote_requests_next_follow_up_idx").on(t.nextFollowUpAt),
  ],
);

/**
 * The working history of a quote (or callback) request: staff comments, and
 * every follow-up — sent from the CRM or logged after a call. A sent follow-up
 * links the communications row that holds the actual message.
 */
export const quoteRequestActivities = pgTable(
  "quote_request_activities",
  {
    id: id(),
    quoteRequestId: text("quote_request_id")
      .notNull()
      .references(() => quoteRequests.id),
    kind: text("kind").notNull(), // comment | follow_up
    /** follow_up only: sms | email | call | voicemail | in_person | other */
    method: text("method"),
    /** The comment, or the note on a logged follow-up. Null on a sent message. */
    body: text("body"),
    communicationId: text("communication_id").references(() => communications.id),
    staffId: text("staff_id").references(() => staffUsers.id),
    createdAt: createdAt(),
  },
  (t) => [index("quote_request_activities_quote_idx").on(t.quoteRequestId, t.createdAt)],
);

export const estimateCounters = pgTable("estimate_counters", {
  id: text("id").primaryKey(), // "default"
  nextNumber: integer("next_number").notNull().default(1000),
});

export const estimates = pgTable(
  "estimates",
  {
    id: id(),
    number: integer("number").notNull().unique(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    vehicleId: text("vehicle_id").references(() => vehicles.id),
    quoteRequestId: text("quote_request_id").references(() => quoteRequests.id),
    status: text("status").notNull().default("draft"),
    // draft | sent | viewed | changes_requested | approved | declined | expired | converted
    discountCents: integer("discount_cents").notNull().default(0),
    taxRateBp: integer("tax_rate_bp").notNull(),
    taxLabel: text("tax_label").notNull().default("HST"),
    depositRequiredCents: integer("deposit_required_cents").notNull().default(0),
    customerMessage: text("customer_message"),
    internalNotes: text("internal_notes"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    viewedAt: timestamp("viewed_at", { withTimezone: true }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    approvalName: text("approval_name"),
    approvalIp: text("approval_ip"),
    approvalUserAgent: text("approval_user_agent"),
    changeRequestMessage: text("change_request_message"),
    convertedToType: text("converted_to_type"), // appointment | job | invoice
    convertedToId: text("converted_to_id"),
    createdByStaffId: text("created_by_staff_id").references(() => staffUsers.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("estimates_customer_idx").on(t.customerId),
    index("estimates_status_idx").on(t.status),
  ],
);

export const estimateLineItems = pgTable(
  "estimate_line_items",
  {
    id: id(),
    estimateId: text("estimate_id")
      .notNull()
      .references(() => estimates.id),
    serviceId: text("service_id").references(() => services.id),
    description: text("description").notNull(),
    quantity: integer("quantity").notNull().default(1),
    unitPriceCents: integer("unit_price_cents").notNull(),
    isOptional: boolean("is_optional").notNull().default(false),
    isSelected: boolean("is_selected").notNull().default(true),
    sort: integer("sort").notNull().default(0),
  },
  (t) => [index("estimate_line_items_est_idx").on(t.estimateId)],
);

/* ------------------------------------------------------------------ */
/* Jobs, inspections, QC                                               */
/* ------------------------------------------------------------------ */

export const jobs = pgTable(
  "jobs",
  {
    id: id(),
    appointmentId: text("appointment_id").references(() => appointments.id),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    vehicleId: text("vehicle_id")
      .notNull()
      .references(() => vehicles.id),
    status: text("status").notNull().default("checked_in"),
    // checked_in | in_progress | ready_for_pickup | completed
    // Existing rows may still hold a status retired in the three-stage
    // pipeline change (inspection, awaiting_approval, ready, paused,
    // quality_check, correction_required). They are never rewritten — read
    // them through normalizeJobStatus in src/lib/job-status.ts.
    assignedStaffId: text("assigned_staff_id").references(() => staffUsers.id),
    resourceId: text("resource_id").references(() => resources.id),
    mileageIn: integer("mileage_in"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    expectedReadyAt: timestamp("expected_ready_at", { withTimezone: true }),
    internalNotes: text("internal_notes"),
    invoiceId: text("invoice_id"),
    /** Stamped once the "time for your next detail?" reminder goes out — prevents duplicate sends. */
    maintenanceReminderSentAt: timestamp("maintenance_reminder_sent_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("jobs_status_idx").on(t.status),
    index("jobs_customer_idx").on(t.customerId),
  ],
);

export const inspections = pgTable("inspections", {
  id: id(),
  jobId: text("job_id")
    .notNull()
    .references(() => jobs.id),
  mileage: integer("mileage"),
  customerConcerns: text("customer_concerns"),
  personalBelongings: text("personal_belongings"),
  additionalWorkIdentified: text("additional_work_identified"),
  signatureFileId: text("signature_file_id"),
  completedByStaffId: text("completed_by_staff_id").references(() => staffUsers.id),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const inspectionFindings = pgTable(
  "inspection_findings",
  {
    id: id(),
    inspectionId: text("inspection_id")
      .notNull()
      .references(() => inspections.id),
    area: text("area").notNull(), // e.g. front_bumper, driver_seat
    type: text("type").notNull(), // scratch | dent | chip | stain | pet_hair | odour | dirt | other
    severity: text("severity").notNull().default("minor"), // minor | moderate | severe
    description: text("description"),
  },
  (t) => [index("inspection_findings_insp_idx").on(t.inspectionId)],
);

/**
 * Customer files & photos. PRIVATE BY DEFAULT.
 * publicConsentAt is a separate, explicit marketing-consent record — photos
 * never become gallery content automatically.
 */
export const files = pgTable(
  "files",
  {
    id: id(),
    entityType: text("entity_type").notNull(), // job | inspection | quote_request | estimate | vehicle | additional_work_request
    entityId: text("entity_id").notNull(),
    kind: text("kind").notNull().default("other"), // checkin | before | progress | after | damage | quote | signature | other
    storageKey: text("storage_key").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull().default(0),
    uploadedByType: text("uploaded_by_type").notNull(), // staff | customer | system
    uploadedById: text("uploaded_by_id"),
    publicConsentAt: timestamp("public_consent_at", { withTimezone: true }),
    publicConsentRecordedBy: text("public_consent_recorded_by"),
    createdAt: createdAt(),
  },
  (t) => [index("files_entity_idx").on(t.entityType, t.entityId)],
);

/**
 * Customer-approved marketing stories. Drafts are private; publishing is
 * allowed only after the server re-checks every linked file's current consent.
 */
export const caseStudies = pgTable(
  "case_studies",
  {
    id: id(),
    slug: text("slug").notNull().unique(),
    title: text("title").notNull(),
    summary: text("summary").notNull().default(""),
    challenge: text("challenge").notNull().default(""),
    process: text("process").notNull().default(""),
    outcome: text("outcome").notNull().default(""),
    primaryServiceId: text("primary_service_id")
      .notNull()
      .references(() => services.id),
    relatedServiceIds: text("related_service_ids").array().notNull().default([]),
    status: text("status").notNull().default("draft"), // draft | published
    consentConfirmedAt: timestamp("consent_confirmed_at", { withTimezone: true }),
    consentConfirmedByStaffId: text("consent_confirmed_by_staff_id").references(() => staffUsers.id),
    privacyCheckedAt: timestamp("privacy_checked_at", { withTimezone: true }),
    privacyCheckedByStaffId: text("privacy_checked_by_staff_id").references(() => staffUsers.id),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdByStaffId: text("created_by_staff_id").notNull().references(() => staffUsers.id),
    updatedByStaffId: text("updated_by_staff_id").notNull().references(() => staffUsers.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("case_studies_status_idx").on(t.status, t.publishedAt),
    index("case_studies_primary_service_idx").on(t.primaryServiceId),
  ],
);

export const caseStudyMedia = pgTable(
  "case_study_media",
  {
    id: id(),
    caseStudyId: text("case_study_id")
      .notNull()
      .references(() => caseStudies.id, { onDelete: "cascade" }),
    fileId: text("file_id")
      .notNull()
      .references(() => files.id),
    role: text("role").notNull().default("result"), // before | after | result
    caption: text("caption").notNull().default(""),
    altText: text("alt_text").notNull(),
    sort: integer("sort").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("case_study_media_case_file_unique").on(t.caseStudyId, t.fileId),
    index("case_study_media_case_sort_idx").on(t.caseStudyId, t.sort),
  ],
);

/**
 * Staff-authored educational articles. Drafts remain private and public pages
 * query published rows only. The body is trusted plain text rendered as safe
 * paragraphs/headings by the application; staff cannot inject HTML.
 */
export const blogPosts = pgTable(
  "blog_posts",
  {
    id: id(),
    slug: text("slug").notNull().unique(),
    title: text("title").notNull(),
    excerpt: text("excerpt").notNull().default(""),
    content: text("content").notNull().default(""),
    seoTitle: text("seo_title"),
    seoDescription: text("seo_description"),
    status: text("status").notNull().default("draft"), // draft | published
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdByStaffId: text("created_by_staff_id").notNull().references(() => staffUsers.id),
    updatedByStaffId: text("updated_by_staff_id").notNull().references(() => staffUsers.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("blog_posts_status_idx").on(t.status, t.publishedAt),
    index("blog_posts_updated_idx").on(t.updatedAt),
  ],
);

export const additionalWorkRequests = pgTable(
  "additional_work_requests",
  {
    id: id(),
    jobId: text("job_id")
      .notNull()
      .references(() => jobs.id),
    description: text("description").notNull(),
    priceCents: integer("price_cents").notNull(),
    extraMinutes: integer("extra_minutes").notNull().default(0),
    status: text("status").notNull().default("pending"), // pending | approved | declined | override_approved
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedVia: text("decided_via"), // customer_link | staff_override
    overrideStaffId: text("override_staff_id").references(() => staffUsers.id),
    overrideReason: text("override_reason"),
    createdByStaffId: text("created_by_staff_id").references(() => staffUsers.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("awr_job_idx").on(t.jobId)],
);

export const qcChecklists = pgTable("qc_checklists", {
  id: id(),
  jobId: text("job_id")
    .notNull()
    .references(() => jobs.id)
    .unique(),
  items: jsonb("items")
    .$type<Record<string, boolean>>()
    .notNull()
    .default({}),
  notes: text("notes"),
  completedByStaffId: text("completed_by_staff_id").references(() => staffUsers.id),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/* ------------------------------------------------------------------ */
/* Invoicing & payments                                                */
/* ------------------------------------------------------------------ */

export const invoiceCounters = pgTable("invoice_counters", {
  id: text("id").primaryKey(), // "default"
  nextNumber: integer("next_number").notNull().default(1000),
});

export const invoices = pgTable(
  "invoices",
  {
    id: id(),
    number: integer("number").notNull().unique(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    vehicleId: text("vehicle_id").references(() => vehicles.id),
    jobId: text("job_id").references(() => jobs.id),
    status: text("status").notNull().default("draft"),
    // draft | sent | partially_paid | paid | overdue | cancelled | refunded
    subtotalCents: integer("subtotal_cents").notNull().default(0),
    discountCents: integer("discount_cents").notNull().default(0),
    taxRateBp: integer("tax_rate_bp").notNull(),
    taxLabel: text("tax_label").notNull().default("HST"),
    taxRegistrationNumber: text("tax_registration_number"),
    taxCents: integer("tax_cents").notNull().default(0),
    /**
     * Set when no tax was charged. `taxRateBp`/`taxCents` are still snapshotted
     * as 0 so historical documents stay self-describing; this flag plus the
     * reason are what make the exemption auditable and reportable.
     */
    taxExempt: boolean("tax_exempt").notNull().default(false),
    taxExemptReason: text("tax_exempt_reason"),
    /**
     * Whether this document added tax: "added" | "none". Existing rows default
     * to "added", which is exactly what they were, so the column is readable by
     * the build that predates it.
     *
     * Paired with `quotedPaymentMethod`, this is what makes a later restatement
     * a query rather than a year of re-entry: the sales recorded with no tax
     * *because of how the customer paid* are
     * `tax_treatment = 'none' AND quoted_payment_method IS NOT NULL`.
     */
    taxTreatment: text("tax_treatment").notNull().default("added"),
    /**
     * How the customer said they would pay, chosen when the invoice is raised.
     * Drives `taxTreatment` (see PAYMENT_METHOD_TAXABLE in src/lib/types.ts) and
     * is what `recordPaymentAction` checks a payment against. NULL means the
     * invoice predates Release 3 or was exempted for some other reason, and no
     * payment-method rule applies to it.
     */
    quotedPaymentMethod: text("quoted_payment_method"),
    /** Required by the staff builders whenever a discount is applied. */
    discountReason: text("discount_reason"),
    /**
     * A voluntary gratuity, added AFTER tax and deliberately kept OUT of
     * `subtotalCents`. A tip is not consideration for a taxable supply, so it
     * carries no HST — and living outside the subtotal is what enforces that
     * for free: `summarizeTax` and `computeProfitAndLoss` both build their base
     * from `subtotal - discount`, so a tip can never reach the tax base or net
     * sales no matter who adds one.
     *
     * Part of `totalCents`, so the balance owing and every payment check follow
     * it without a second rule.
     */
    tipCents: integer("tip_cents").notNull().default(0),
    /**
     * Set when the tip was expressed as a percentage (1500 = 15%), so the
     * document can say "Tip (15%)" rather than only a dollar figure. NULL means
     * a flat amount was typed. Provenance only — `tipCents` is always the
     * authoritative number and no arithmetic re-derives it from this, because a
     * later edit to the lines must not silently move a tip the customer chose.
     */
    tipBasisBp: integer("tip_basis_bp"),
    totalCents: integer("total_cents").notNull().default(0),
    depositAppliedCents: integer("deposit_applied_cents").notNull().default(0),
    /**
     * The date the invoice is issued for, which may be backdated for work
     * already performed. Reads fall back to `createdAt` for rows predating
     * this column.
     */
    invoiceDate: timestamp("invoice_date", { withTimezone: true }),
    /** Set for invoices raised by hand rather than derived from a job. */
    createdByStaffId: text("created_by_staff_id").references(() => staffUsers.id),
    dueAt: timestamp("due_at", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledByStaffId: text("cancelled_by_staff_id").references(() => staffUsers.id),
    cancellationReason: text("cancellation_reason"),
    notes: text("notes"),
    /**
     * Addresses copied on the invoice email, captured when staff send it.
     * Persisted on the invoice rather than only on the communications row
     * because the receipt has to reach the same people — a bookkeeper who was
     * CC'd the bill needs the payment confirmation to reconcile against.
     *
     * Re-sending replaces the list: what is here is always who the *current*
     * send copied, never an accumulated history. The per-message history lives
     * on `communications.cc`.
     */
    ccEmails: text("cc_emails").array().notNull().default([]),
    /** Stamped once the post-payment review-request send fires — prevents duplicate sends. */
    reviewRequestSentAt: timestamp("review_request_sent_at", { withTimezone: true }),
    /**
     * What the customer told us from their account workspace: "we'll pay by
     * cheque" or "we'll pay in person". Information for staff only — it moves
     * no status and settles nothing, because a promise to pay is not a
     * payment. Cleared by nothing; the payment that arrives is what matters.
     */
    customerPayIntent: text("customer_pay_intent"), // cheque | in_person
    customerPayIntentAt: timestamp("customer_pay_intent_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("invoices_customer_idx").on(t.customerId),
    index("invoices_status_idx").on(t.status),
  ],
);

export const invoiceLineItems = pgTable(
  "invoice_line_items",
  {
    id: id(),
    invoiceId: text("invoice_id")
      .notNull()
      .references(() => invoices.id),
    serviceId: text("service_id").references(() => services.id),
    description: text("description").notNull(),
    quantity: integer("quantity").notNull().default(1),
    unitPriceCents: integer("unit_price_cents").notNull(),
    sort: integer("sort").notNull().default(0),
  },
  (t) => [index("invoice_line_items_inv_idx").on(t.invoiceId)],
);

/**
 * A single invoice may cover several fleet jobs. `invoices.jobId` remains the
 * convenient legacy pointer for normal one-job invoices; this join is the
 * authoritative multi-job relationship and enforces one invoice per job.
 */
export const invoiceJobs = pgTable(
  "invoice_jobs",
  {
    id: id(),
    invoiceId: text("invoice_id")
      .notNull()
      .references(() => invoices.id),
    jobId: text("job_id")
      .notNull()
      .references(() => jobs.id),
    createdAt: createdAt(),
  },
  (t) => [
    index("invoice_jobs_invoice_idx").on(t.invoiceId),
    uniqueIndex("invoice_jobs_job_uq").on(t.jobId),
    uniqueIndex("invoice_jobs_invoice_job_uq").on(t.invoiceId, t.jobId),
  ],
);

export const payments = pgTable(
  "payments",
  {
    id: id(),
    invoiceId: text("invoice_id").references(() => invoices.id),
    appointmentId: text("appointment_id").references(() => appointments.id),
    customerId: text("customer_id").references(() => customers.id),
    // See MANUAL_PAYMENT_METHODS in src/lib/types.ts, plus "helcim" (online or
    // card on file) and "helcim_terminal". "stripe" and "fake" survive only on
    // rows written before Helcim replaced them.
    provider: text("provider").notNull(),
    providerRef: text("provider_ref"),
    /**
     * The Helcim checkout this row was paid through. One checkout can settle
     * several invoices — a fleet paying a month's bills at once — so the link
     * runs from each payment to its checkout, not the other way round.
     */
    checkoutId: text("checkout_id").references(() => paymentCheckouts.id),
    /**
     * The gift card this row belongs to. Two very different rows carry it:
     * - provider "helcim" with no invoice: the money paid to BUY the card;
     * - provider "gift_card" on an invoice: the card being SPENT (or, as a
     *   refund, credited back). No new money moves on these, so every
     *   cash-received total leaves provider "gift_card" out.
     */
    giftCardId: text("gift_card_id").references((): AnyPgColumn => giftCards.id),
    /** Client- or system-supplied key; unique constraint makes retries no-ops. */
    idempotencyKey: text("idempotency_key").notNull().unique(),
    kind: text("kind").notNull(), // deposit | payment | refund
    amountCents: integer("amount_cents").notNull(),
    status: text("status").notNull().default("pending"), // pending | succeeded | failed
    failureReason: text("failure_reason"),
    receivedAt: timestamp("received_at", { withTimezone: true }),
    recordedByStaffId: text("recorded_by_staff_id").references(() => staffUsers.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("payments_invoice_idx").on(t.invoiceId),
    index("payments_checkout_idx").on(t.checkoutId),
    index("payments_gift_card_idx").on(t.giftCardId),
  ],
);

/** Raw provider webhook events; unique event id = duplicate deliveries are no-ops. */
export const webhookEvents = pgTable("webhook_events", {
  id: id(),
  provider: text("provider").notNull(),
  eventId: text("event_id").notNull().unique(),
  eventType: text("event_type").notNull(),
  payload: jsonb("payload").notNull(),
  processedAt: timestamp("processed_at", { withTimezone: true }),
  error: text("error"),
  createdAt: createdAt(),
});

/* ------------------------------------------------------------------ */
/* Communications                                                      */
/* ------------------------------------------------------------------ */

export const communications = pgTable(
  "communications",
  {
    id: id(),
    customerId: text("customer_id").references(() => customers.id),
    leadId: text("lead_id").references(() => leads.id),
    direction: text("direction").notNull().default("outbound"), // outbound | inbound | internal
    channel: text("channel").notNull(), // email | sms | phone | internal
    kind: text("kind").notNull(), // confirmation | reminder | estimate | approval_request | deposit_reminder |
    // delay | ready | invoice | receipt | review_request | maintenance | marketing | manual | follow_up | note | lead_ack |
    // reply | opt_stop | opt_start (inbound, written by the Twilio webhook)
    subject: text("subject"),
    /** Addresses copied on this specific send. Email only; always empty for SMS. */
    cc: text("cc").array().notNull().default([]),
    body: text("body").notNull(),
    relatedEntityType: text("related_entity_type"),
    relatedEntityId: text("related_entity_id"),
    status: text("status").notNull().default("logged"), // queued | sent | failed | logged | received
    providerRef: text("provider_ref"),
    /**
     * The customer's own address on this message — the number or address we
     * sent to, or the one a reply came from.
     *
     * Until the replies inbox this was not stored at all, and an inbound SMS
     * from a number we do not recognise recorded NOTHING identifying: both ids
     * are null on such a row, and the sender's number survived only inside
     * `webhook_events.payload`. A reply nobody can attribute is a reply nobody
     * can answer. Kept alongside the ids rather than replacing them, because a
     * person can change their number and the history must not follow it.
     */
    contactAddress: text("contact_address"),
    /** normalizeDestination() of the above — the key conversations thread on. */
    contactAddressNormalized: text("contact_address_normalized"),
    /**
     * When a staff member saw this reply, and who. Outbound rows keep both null
     * forever: there is nothing to read on a message the shop sent itself.
     */
    readAt: timestamp("read_at", { withTimezone: true }),
    readByStaffId: text("read_by_staff_id").references(() => staffUsers.id),
    createdByStaffId: text("created_by_staff_id").references(() => staffUsers.id),
    createdAt: createdAt(),
  },
  (t) => [
    index("communications_customer_idx").on(t.customerId),
    index("communications_lead_idx").on(t.leadId),
    index("communications_contact_idx").on(t.contactAddressNormalized),
    /** The unread badge in the admin rail runs on every page load. */
    index("communications_inbound_idx").on(t.direction, t.readAt),
  ],
);

export const messageTemplates = pgTable("message_templates", {
  id: id(),
  key: text("key").notNull().unique(), // booking_confirmation, appointment_reminder, …
  channel: text("channel").notNull(), // email | sms
  subject: text("subject"),
  body: text("body").notNull(),
  active: boolean("active").notNull().default(true),
  updatedAt: updatedAt(),
});

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

/** Key/value JSON settings store. See src/lib/settings.ts for typed access + defaults. */
export const businessSettings = pgTable("business_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: updatedAt(),
  updatedByStaffId: text("updated_by_staff_id"),
});

/**
 * Provider API credentials (Twilio, Resend), encrypted at rest.
 *
 * Deliberately NOT part of business_settings: getPublicSettings() loads that
 * whole table into public server components, so a secret stored there would be
 * one careless prop away from the browser. Nothing here is ever returned to a
 * client — see src/lib/integrations.ts for the only accessor.
 */
export const integrationCredentials = pgTable("integration_credentials", {
  key: text("key").primaryKey(),
  /** AES-256-GCM ciphertext, `v1:<iv>:<authTag>:<payload>`, all base64url. */
  valueEncrypted: text("value_encrypted").notNull(),
  updatedAt: updatedAt(),
  updatedByStaffId: text("updated_by_staff_id"),
});

/* ------------------------------------------------------------------ */
/* Bookkeeping                                                         */
/* ------------------------------------------------------------------ */

/**
 * Where the money goes. Seeded from DEFAULT_EXPENSE_CATEGORIES on first run and
 * editable afterwards — the owners rename and add to these, so nothing in the
 * code may match on a category name.
 */
export const expenseCategories = pgTable("expense_categories", {
  id: id(),
  name: text("name").notNull(),
  /** Worker/Manager pay. Expenses here must name the staff member they paid. */
  isPayroll: boolean("is_payroll").notNull().default(false),
  sort: integer("sort").notNull().default(0),
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/**
 * A bill that arrives every month (rent, hydro, insurance).
 *
 * In the spreadsheet these were phantom formula cells — you could not mark one
 * paid, attach an invoice number, or reconcile it. Here the monthly generator
 * turns each active bill into a REAL `expenses` row, which is why the P&L never
 * adds recurring bills separately: they are already in the expense total.
 *
 * Months are business-local "YYYY-MM" text rather than dates. A bill belongs to
 * a calendar month, not an instant, so there is no timezone to get wrong.
 */
export const recurringBills = pgTable(
  "recurring_bills",
  {
    id: id(),
    name: text("name").notNull(),
    categoryId: text("category_id")
      .notNull()
      .references(() => expenseCategories.id),
    amountCents: integer("amount_cents").notNull().default(0),
    startMonth: text("start_month").notNull(),
    /** Null means "until further notice". */
    endMonth: text("end_month"),
    paidBy: text("paid_by").notNull().default("preauthorized"),
    /**
     * Seeded bills ship INACTIVE. Their amounts are starting points taken from
     * the tracker, and generating real expense rows from an unconfirmed figure
     * would invent financial history. The owner confirms each amount and turns
     * the bill on.
     */
    active: boolean("active").notNull().default(false),
    notes: text("notes"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("recurring_bills_active_idx").on(t.active)],
);

/**
 * One row per outgoing payment. `amount_cents` is what left the bank
 * (tax-inclusive); `tax_paid_cents` is the HST portion of it, which is what
 * feeds input tax credits on the tax report.
 *
 * Deleting an expense is a real DELETE, unlike the invoice/payment tables —
 * this is internal bookkeeping, not a document issued to a customer, and the
 * owners expect a mistyped row to disappear the way a spreadsheet row does. The
 * full row is written to `audit_log.before` first, so the ledger stays
 * reconstructible.
 */
export const expenses = pgTable(
  "expenses",
  {
    id: id(),
    expenseDate: timestamp("expense_date", { withTimezone: true }).notNull(),
    categoryId: text("category_id")
      .notNull()
      .references(() => expenseCategories.id),
    paidTo: text("paid_to"),
    /** Required when the category is a payroll one — see validateExpenseInput. */
    staffUserId: text("staff_user_id").references(() => staffUsers.id),
    description: text("description"),
    amountCents: integer("amount_cents").notNull(),
    taxPaidCents: integer("tax_paid_cents").notNull().default(0),
    paidBy: text("paid_by").notNull().default("other"),
    /** Invoice or cheque number. */
    reference: text("reference"),
    autoGenerated: boolean("auto_generated").notNull().default(false),
    recurringBillId: text("recurring_bill_id").references(() => recurringBills.id),
    /** Business-local "YYYY-MM" the generator created this row for. */
    periodMonth: text("period_month"),
    /** Stamped when the owner ticks a generated bill off on the Home card. */
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    confirmedByStaffId: text("confirmed_by_staff_id").references(() => staffUsers.id),
    notes: text("notes"),
    createdByStaffId: text("created_by_staff_id").references(() => staffUsers.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("expenses_date_idx").on(t.expenseDate),
    index("expenses_category_idx").on(t.categoryId),
    index("expenses_staff_idx").on(t.staffUserId),
    /**
     * Makes "never create a second row for the same bill and month" a database
     * guarantee rather than a code convention, the same way invoice_jobs_job_uq
     * and payments.idempotency_key work. Hand-entered expenses leave both
     * columns NULL, and Postgres treats NULLs as distinct, so they never
     * collide with each other.
     */
    uniqueIndex("expenses_recurring_period_uq").on(t.recurringBillId, t.periodMonth),
  ],
);

/* ------------------------------------------------------------------ */
/* Labour                                                              */
/* ------------------------------------------------------------------ */

/**
 * One row per staff member per working day — the tracker's "Worker Hours" tab.
 *
 * `minutes` is an integer, not the spec's decimal(5,2) hours: this codebase has
 * a no-floats rule in financial math and already counts working time in minutes
 * (`durationMin`) everywhere else. Hours are a display format, not a stored one.
 *
 * `pay_earned_cents` is computed at save time from the staff member's rate and
 * then FROZEN, exactly the way an invoice snapshots its prices. A raise in
 * October must never rewrite what someone earned in September.
 *
 * `work_date` is noon business-local stored as UTC, the same convention as
 * `expenses.expense_date`: a calendar day the shop worked, pinned to an instant
 * that cannot drift into the neighbouring day — and therefore deterministic
 * enough for the unique index below to mean "one row per person per day".
 */
export const timesheets = pgTable(
  "timesheets",
  {
    id: id(),
    workDate: timestamp("work_date", { withTimezone: true }).notNull(),
    staffUserId: text("staff_user_id")
      .notNull()
      .references(() => staffUsers.id),
    minutes: integer("minutes").notNull().default(0),
    payEarnedCents: integer("pay_earned_cents").notNull().default(0),
    notes: text("notes"),
    createdByStaffId: text("created_by_staff_id").references(() => staffUsers.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("timesheets_date_idx").on(t.workDate),
    index("timesheets_staff_idx").on(t.staffUserId),
    /**
     * The week grid saves a whole week at once and the shop has more than one
     * phone. Making "one row per person per day" a database guarantee means a
     * double submission upserts rather than double-counting a day's pay.
     */
    uniqueIndex("timesheets_staff_day_uq").on(t.staffUserId, t.workDate),
  ],
);

/* ------------------------------------------------------------------ */
/* Marketing outreach                                                  */
/* ------------------------------------------------------------------ */

/**
 * Permanent do-not-contact list, keyed by destination rather than by person.
 *
 * A consent flag on a customer or lead is not enough: the same phone number
 * arrives again as a fresh lead through the booking form, and a row keyed to
 * the old lead would not stop the next campaign. Keying on the normalized
 * destination means an opt-out survives re-entry, duplicate records, and a
 * lead being converted into a customer.
 *
 * Twilio already blocks a number that replied STOP on its own side. This table
 * is what makes that opt-out visible to us and binding on the OTHER channel and
 * on every future campaign.
 */
export const marketingSuppressions = pgTable(
  "marketing_suppressions",
  {
    id: id(),
    channel: text("channel").notNull(), // email | sms
    /** Normalized: bare digits for sms, lowercased/trimmed for email. */
    destination: text("destination").notNull(),
    reason: text("reason").notNull(), // stop_reply | unsubscribe_link | manual | complaint
    /** Free-text provenance, e.g. the inbound keyword or the staff member. */
    source: text("source"),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("marketing_suppressions_channel_dest_uq").on(t.channel, t.destination)],
);

/**
 * One outbound marketing push: a channel, a message body with {{placeholders}},
 * and the list of people it goes to. Deliberately separate from
 * `message_templates`, which holds the transactional templates the automations
 * send on their own — a campaign is a one-off the owner writes, reviews and
 * releases in batches.
 */
export const outreachCampaigns = pgTable("outreach_campaigns", {
  id: id(),
  name: text("name").notNull(),
  channel: text("channel").notNull(), // email | sms
  subject: text("subject"), // email only
  body: text("body").notNull(),
  /**
   * A pasted HTML email, email channel only. Kept BESIDE `body` rather than
   * replacing it: `body` stays the plain-text alternative of the same message.
   * Every HTML mail goes out multipart, because an HTML-only send is both worse
   * for deliverability and unreadable to anyone whose client blocks HTML.
   */
  bodyHtml: text("body_html"),
  /** How the list was built — 'manual', 'no_show', 'cancelled' or 'missed'. */
  audience: text("audience"),
  status: text("status").notNull().default("draft"), // draft | sending | paused | completed | cancelled
  /**
   * Off by default, and the reason a second campaign cannot quietly re-text
   * everyone in the first. Turning it on is a deliberate act by the owner.
   */
  allowRecontact: boolean("allow_recontact").notNull().default(false),
  createdByStaffId: text("created_by_staff_id").references(() => staffUsers.id),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/**
 * A single person on a campaign, with the destination and merge values
 * SNAPSHOTTED at queue time. Editing the lead afterwards must not retroactively
 * change what we can prove we sent, and the rendered body is stored on the row
 * once it goes out for the same reason.
 */
export const outreachRecipients = pgTable(
  "outreach_recipients",
  {
    id: id(),
    campaignId: text("campaign_id")
      .notNull()
      .references(() => outreachCampaigns.id),
    leadId: text("lead_id").references(() => leads.id),
    customerId: text("customer_id").references(() => customers.id),
    destination: text("destination").notNull(),
    destinationNormalized: text("destination_normalized").notNull(),
    firstName: text("first_name").notNull().default(""),
    companyName: text("company_name").notNull().default(""),
    /**
     * The missed appointment this recipient was built from, and the reason and
     * date AS THEY READ WHEN QUEUED. Snapshotted for the same reason the merge
     * values are (DECISIONS.md #20) — reopening or editing the appointment
     * later must not change what we can show the campaign was built from.
     */
    appointmentId: text("appointment_id").references(() => appointments.id),
    contextNote: text("context_note"),
    lastVisitLabel: text("last_visit_label"),
    status: text("status").notNull().default("pending"), // pending | claimed | sent | failed | skipped
    /** Why a row was skipped or failed, shown verbatim in the admin list. */
    skipReason: text("skip_reason"),
    renderedBody: text("rendered_body"),
    communicationId: text("communication_id").references(() => communications.id),
    /**
     * Set in a short transaction before the provider call, so two staff hitting
     * "send next 10" at once cannot claim the same rows. A row stuck in
     * `claimed` means the send crashed mid-flight and needs a human look — it
     * is never silently retried.
     */
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("outreach_recipients_campaign_idx").on(t.campaignId),
    /**
     * The same number typed twice — as two cards, or as a lead and a customer —
     * is one recipient. This is the guarantee behind "never text anyone twice".
     */
    uniqueIndex("outreach_recipients_campaign_dest_uq").on(t.campaignId, t.destinationNormalized),
    index("outreach_recipients_dest_idx").on(t.destinationNormalized),
    index("outreach_recipients_appointment_idx").on(t.appointmentId),
  ],
);

/* ------------------------------------------------------------------ */
/* New-customer offer claims                                           */
/* ------------------------------------------------------------------ */

/**
 * One claim of the new-customer wash offer.
 *
 * DECISIONS.md #14 set the condition for promoting the settings blob to a
 * table: "several offers at once, usage caps, or per-campaign reporting". This
 * offer needs a usage cap on two different keys — one wash per person, one per
 * licence plate — so the claims live here while the offer's PRICES stay in
 * business_settings, where staff can change them without a deploy.
 *
 * The two caps are enforced by partial unique indexes rather than by a query,
 * because a query loses the race and an index cannot. See the migration for
 * the `WHERE` clauses, which Drizzle's uniqueIndex().where() emits.
 */
export const offerClaims = pgTable(
  "offer_claims",
  {
    id: id(),
    /**
     * Which campaign this claim belongs to, so a second offer later does not
     * inherit this one's caps. Matches BusinessSettings.washOffer.code.
     */
    offerCode: text("offer_code").notNull(),
    /** The code the customer holds, canonical form (no separator), e.g. PTW7QK2MB. */
    code: text("code").notNull(),
    firstName: text("first_name").notNull(),
    lastName: text("last_name").notNull().default(""),
    email: text("email"),
    phone: text("phone"),
    /**
     * The two caps' keys. Same normalizers as everywhere else in the app
     * (src/lib/phone.ts), so a number entered at the counter and a number
     * typed on the landing page collide exactly when they are the same number.
     */
    phoneNormalized: text("phone_normalized"),
    emailNormalized: text("email_normalized"),
    /**
     * Vehicle size as the CUSTOMER described it on the landing page. Advisory
     * only — the price is settled from the real category chosen in the booking
     * wizard, so somebody who picks "car" and arrives in a truck pays the truck
     * price rather than being told the offer is void.
     */
    vehicleSize: text("vehicle_size").notNull().default("car"), // car | suv
    marketingConsent: boolean("marketing_consent").notNull().default(false),
    marketingConsentAt: timestamp("marketing_consent_at", { withTimezone: true }),
    /**
     * The offer terms as published when this code was issued. Snapshotted for
     * the same reason tax_label is (decision 6): editing the terms later must
     * not change what this customer agreed to.
     */
    termsVersion: text("terms_version").notNull().default(""),
    attribution: jsonb("attribution").$type<Attribution>(),
    /** issued | booked | redeemed | expired | void */
    status: text("status").notNull().default("issued"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    leadId: text("lead_id").references(() => leads.id),
    customerId: text("customer_id").references(() => customers.id),
    appointmentId: text("appointment_id").references(() => appointments.id),
    bookedAt: timestamp("booked_at", { withTimezone: true }),
    /**
     * The licence plate this offer was actually spent on, normalized.
     *
     * Deliberately NOT collected online: a plate typed by a stranger proves
     * nothing and asking for one costs conversions. It is entered by staff when
     * the car is in front of them, which is the only point at which it is a
     * fact — and the partial unique index below is what then makes "one
     * promotional wash per plate" true rather than merely intended.
     */
    redeemedPlateNormalized: text("redeemed_plate_normalized"),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
    redeemedByStaffId: text("redeemed_by_staff_id").references(() => staffUsers.id),
    /** How many nudges have gone out, so the cron never repeats one. */
    remindersSent: integer("reminders_sent").notNull().default(0),
    lastReminderAt: timestamp("last_reminder_at", { withTimezone: true }),
    /**
     * Nudges staff sent by hand from Outreach → First-wash nudges, counted
     * apart from `remindersSent` so a manual text never moves the automatic
     * schedule along. Counted only once the provider accepted the message.
     *
     * The `last_*` stamps are also the one-a-day guard: they are set by a
     * conditional UPDATE before anything is sent, so two staff pressing send
     * on the same person at the same moment text them once.
     */
    smsNudgesSent: integer("sms_nudges_sent").notNull().default(0),
    emailNudgesSent: integer("email_nudges_sent").notNull().default(0),
    lastSmsNudgeAt: timestamp("last_sms_nudge_at", { withTimezone: true }),
    lastEmailNudgeAt: timestamp("last_email_nudge_at", { withTimezone: true }),
    voidReason: text("void_reason"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("offer_claims_code_uq").on(t.code),
    // The caps. `void` is excluded so staff can release a claim taken in error
    // — a duplicate, or a number typed wrong — and let that person claim again.
    uniqueIndex("offer_claims_offer_phone_uq")
      .on(t.offerCode, t.phoneNormalized)
      .where(sql`${t.phoneNormalized} is not null and ${t.status} <> 'void'`),
    uniqueIndex("offer_claims_offer_email_uq")
      .on(t.offerCode, t.emailNormalized)
      .where(sql`${t.emailNormalized} is not null and ${t.status} <> 'void'`),
    // One promotional wash per plate, for the life of the campaign. Not scoped
    // by status: a redeemed plate stays spent even if the claim is later voided.
    uniqueIndex("offer_claims_offer_plate_uq")
      .on(t.offerCode, t.redeemedPlateNormalized)
      .where(sql`${t.redeemedPlateNormalized} is not null`),
    index("offer_claims_status_idx").on(t.status, t.expiresAt),
    index("offer_claims_appointment_idx").on(t.appointmentId),
  ],
);

/* ------------------------------------------------------------------ */
/* Online payments (Helcim)                                            */
/* ------------------------------------------------------------------ */

/**
 * What a checkout pays for. Every money-moving checkout settles one or more
 * INVOICES (or, for a deposit or prepayment, one appointment), so the invoice
 * stays the tax document for everything the shop sells — memberships and
 * Winter Passes included. The membership and pass ids ride along so the
 * finalizer can do the one extra thing those sales need: store the card, or
 * switch a plan.
 */
export type CheckoutSubject = {
  /** Invoice balances this checkout pays, each to the cent. */
  allocations?: { invoiceId: string; amountCents: number }[];
  /** Deposit or full prepayment against a booking (no invoice exists yet). */
  appointmentId?: string;
  appointmentPurpose?: "deposit" | "prepay";
  membershipId?: string;
  periodId?: string;
  /** Upgrade target, applied once the difference is paid. */
  toPlanId?: string;
  passId?: string;
  /** A gift card being bought; activated when this checkout is paid. */
  giftCardId?: string;
};

/**
 * One attempt to take a card payment through Helcim: a HelcimPay.js session on
 * our page, a push to the Smart Terminal, or a charge to a card on file.
 *
 * `reference` is ours and unique. It travels to Helcim as the invoice number on
 * the transaction, which is what lets the hourly reconciliation ask Helcim
 * "did this one get paid?" after a browser closed mid-payment or a webhook
 * never arrived. It is also why a retried charge is never a guess: Helcim
 * forgets idempotency keys after five minutes, but not invoice numbers.
 */
export const paymentCheckouts = pgTable(
  "payment_checkouts",
  {
    id: id(),
    // invoices | appointment_deposit | appointment_prepay | winter_pass |
    // membership_signup | membership_charge | membership_upgrade | card_update | terminal
    kind: text("kind").notNull(),
    channel: text("channel").notNull(), // online | terminal | card_on_file
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    reference: text("reference").notNull().unique(),
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull().default("CAD"),
    status: text("status").notNull().default("open"), // open | succeeded | failed | expired
    subject: jsonb("subject").$type<CheckoutSubject>().notNull().default({}),
    /**
     * HelcimPay.js session tokens, valid for 60 minutes. Stored so a customer
     * who reloads the page resumes the SAME session rather than opening a
     * second one for the same bill. Low sensitivity by design: the checkout
     * token can only render a form that pays us, and the secret token only
     * checks a response hash — the transaction itself is always re-read from
     * Helcim's API before anything is marked paid.
     */
    checkoutToken: text("checkout_token"),
    secretToken: text("secret_token"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    helcimTransactionId: text("helcim_transaction_id").unique(),
    helcimCustomerCode: text("helcim_customer_code"),
    /** Card token Helcim returned, kept when the checkout saved a card. */
    cardToken: text("card_token"),
    cardLabel: text("card_label"),
    deviceCode: text("device_code"),
    failureReason: text("failure_reason"),
    /** The transaction as Helcim's API reported it, for support and audit. */
    transaction: jsonb("transaction"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdByStaffId: text("created_by_staff_id").references(() => staffUsers.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("payment_checkouts_status_idx").on(t.status, t.createdAt),
    index("payment_checkouts_customer_idx").on(t.customerId),
  ],
);

/* ------------------------------------------------------------------ */
/* Memberships & Winter Pass                                           */
/* ------------------------------------------------------------------ */

/**
 * A monthly plan. Data, not code: the owners rename and reprice these in
 * Memberships → Settings, and a summer plan is a new row.
 *
 * `includedBenefits` uses a fixed vocabulary (see MEMBERSHIP_BENEFITS in
 * src/lib/memberships/plans.ts) — "wash", "interior" — each mapped to the
 * catalogue service it stands for. `rank` orders the plans so "upgrade" has a
 * direction: a higher rank is an upgrade, and only an upgrade is charged now.
 */
export const membershipPlans = pgTable("membership_plans", {
  id: id(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  tagline: text("tagline"),
  /** Bullet points shown on /winter and in the account, in order. */
  features: text("features").array().notNull().default([]),
  /** Before tax. HST is added on the invoice, like every other sale. */
  monthlyPriceCents: integer("monthly_price_cents").notNull(),
  /** Member discount on eligible detailing packages and add-ons. */
  discountBp: integer("discount_bp").notNull().default(0),
  includedBenefits: text("included_benefits").array().notNull().default([]),
  rank: integer("rank").notNull().default(0),
  active: boolean("active").notNull().default(true),
  sort: integer("sort").notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

/**
 * One car's membership. One live membership per vehicle is a database rule
 * (the partial unique index below), because the benefit is the car's — a
 * household sharing one plan across three cars is the abuse it prevents.
 *
 * Status: pending (sign-up started, first month not paid) | active |
 * past_due (a monthly charge failed; benefits paused while it is retried) |
 * canceled. "Cancel at the end of the month" is `cancelAtPeriodEnd` on an
 * active membership, not a status of its own: the member keeps every benefit
 * until the paid month runs out.
 */
export const memberships = pgTable(
  "memberships",
  {
    id: id(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    vehicleId: text("vehicle_id")
      .notNull()
      .references(() => vehicles.id),
    planId: text("plan_id")
      .notNull()
      .references(() => membershipPlans.id),
    status: text("status").notNull().default("pending"),
    /**
     * Pre-tax monthly price this member pays. Snapshotted from the plan at
     * sign-up and on every plan change, so the owner repricing a plan for new
     * members never silently reprices the ones who already agreed to a figure.
     */
    priceCents: integer("price_cents").notNull(),
    helcimCustomerCode: text("helcim_customer_code"),
    cardToken: text("card_token"),
    /** e.g. "Visa •••• 9990" — display only. */
    cardLabel: text("card_label"),
    currentPeriodStart: timestamp("current_period_start", { withTimezone: true }),
    /** When the paid month ends — and therefore when the next charge is due. */
    currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
    cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
    cancelRequestedAt: timestamp("cancel_requested_at", { withTimezone: true }),
    canceledAt: timestamp("canceled_at", { withTimezone: true }),
    cancelReason: text("cancel_reason"),
    failedAttempts: integer("failed_attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    pastDueSince: timestamp("past_due_since", { withTimezone: true }),
    /**
     * A scheduled move to another plan (the season changing), applied at the
     * first billing date on or after `nextPlanFrom`. The member is told
     * `noticeDays` before; `nextPlanNoticeSentAt` is what stops the cron
     * telling them twice.
     */
    nextPlanId: text("next_plan_id").references(() => membershipPlans.id),
    nextPlanFrom: timestamp("next_plan_from", { withTimezone: true }),
    nextPlanNoticeSentAt: timestamp("next_plan_notice_sent_at", { withTimezone: true }),
    /** Terms and recurring-charge authorization as accepted at sign-up. */
    termsVersion: text("terms_version").notNull().default(""),
    authorizedAt: timestamp("authorized_at", { withTimezone: true }),
    lastReminderAt: timestamp("last_reminder_at", { withTimezone: true }),
    createdByStaffId: text("created_by_staff_id").references(() => staffUsers.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("memberships_live_vehicle_uq")
      .on(t.vehicleId)
      .where(sql`${t.status} in ('pending', 'active', 'past_due')`),
    index("memberships_customer_idx").on(t.customerId),
    index("memberships_due_idx").on(t.status, t.currentPeriodEnd),
  ],
);

/**
 * One billed month. The unique (membership, period start) index is what makes
 * billing idempotent: two racing cron ticks, or a tick that dies after charging
 * and is run again, can only ever produce one row — and so one invoice and one
 * charge — per month.
 */
export const membershipPeriods = pgTable(
  "membership_periods",
  {
    id: id(),
    membershipId: text("membership_id")
      .notNull()
      .references(() => memberships.id),
    planId: text("plan_id")
      .notNull()
      .references(() => membershipPlans.id),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    /** Pre-tax amount billed for this month. */
    amountCents: integer("amount_cents").notNull(),
    invoiceId: text("invoice_id").references(() => invoices.id),
    status: text("status").notNull().default("due"), // due | paid | failed | waived
    attempts: integer("attempts").notNull().default(0),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("membership_periods_start_uq").on(t.membershipId, t.periodStart),
    index("membership_periods_invoice_idx").on(t.invoiceId),
  ],
);

/**
 * A monthly benefit used. Unique per (period, benefit) among live rows, so
 * "one wash a month, no rollover" is enforced by the database rather than by
 * whoever is at the counter. Voiding (a cancelled booking) frees the month's
 * benefit again.
 */
export const membershipRedemptions = pgTable(
  "membership_redemptions",
  {
    id: id(),
    membershipId: text("membership_id")
      .notNull()
      .references(() => memberships.id),
    periodId: text("period_id")
      .notNull()
      .references(() => membershipPeriods.id),
    benefit: text("benefit").notNull(), // wash | interior
    appointmentId: text("appointment_id").references(() => appointments.id),
    invoiceId: text("invoice_id").references(() => invoices.id),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }).notNull().defaultNow(),
    redeemedByStaffId: text("redeemed_by_staff_id").references(() => staffUsers.id),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidReason: text("void_reason"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("membership_redemptions_live_uq")
      .on(t.periodId, t.benefit)
      .where(sql`${t.voidedAt} is null`),
    index("membership_redemptions_appointment_idx").on(t.appointmentId),
  ],
);

/**
 * A prepaid Winter Pass: a fixed number of hand washes for one car, valid
 * between two dates. Issued `pending_payment` with its sale invoice and
 * activated by that invoice being paid in full — whether the customer paid
 * online or in cash at the counter, which is what keeps the pass inside the
 * payment-method tax rule like any other sale.
 */
export const winterPasses = pgTable(
  "winter_passes",
  {
    id: id(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    vehicleId: text("vehicle_id")
      .notNull()
      .references(() => vehicles.id),
    saleInvoiceId: text("sale_invoice_id").references(() => invoices.id),
    status: text("status").notNull().default("pending_payment"), // pending_payment | active | void
    washesTotal: integer("washes_total").notNull(),
    /** Pre-tax price as sold, for support and reporting. */
    priceCents: integer("price_cents").notNull(),
    validFrom: timestamp("valid_from", { withTimezone: true }).notNull(),
    validUntil: timestamp("valid_until", { withTimezone: true }).notNull(),
    termsVersion: text("terms_version").notNull().default(""),
    activatedAt: timestamp("activated_at", { withTimezone: true }),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidReason: text("void_reason"),
    createdByStaffId: text("created_by_staff_id").references(() => staffUsers.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("winter_passes_customer_idx").on(t.customerId),
    index("winter_passes_vehicle_idx").on(t.vehicleId),
    index("winter_passes_invoice_idx").on(t.saleInvoiceId),
  ],
);

/** One wash taken from a pass. Wash numbers are unique among live rows. */
export const winterPassRedemptions = pgTable(
  "winter_pass_redemptions",
  {
    id: id(),
    passId: text("pass_id")
      .notNull()
      .references(() => winterPasses.id),
    washNumber: integer("wash_number").notNull(),
    appointmentId: text("appointment_id").references(() => appointments.id),
    invoiceId: text("invoice_id").references(() => invoices.id),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }).notNull().defaultNow(),
    redeemedByStaffId: text("redeemed_by_staff_id").references(() => staffUsers.id),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidReason: text("void_reason"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("winter_pass_redemptions_live_uq")
      .on(t.passId, t.washNumber)
      .where(sql`${t.voidedAt} is null`),
    index("winter_pass_redemptions_appointment_idx").on(t.appointmentId),
  ],
);

/* ------------------------------------------------------------------ */
/* Gift cards                                                          */
/* ------------------------------------------------------------------ */

/**
 * A digital gift card: a dollar balance bought online and emailed to someone.
 *
 * Deliberately NOT an invoice. Selling a gift card is not a taxable supply
 * and not a sale — the money is held for the holder until it is spent — so
 * the card carries no tax and never reaches net sales. Tax and sales happen on
 * the invoice the card later pays, where "gift_card" is one more payment
 * method (DECISIONS #60).
 *
 * `balanceCents` is a cache of the ledger in `gift_card_entries`, written only
 * under a row lock on this card, so two tills can never spend the same dollars.
 * The code is stored as typed by nobody: normalized (upper case, no dashes).
 */
export const giftCards = pgTable(
  "gift_cards",
  {
    id: id(),
    code: text("code").notNull().unique(),
    status: text("status").notNull().default("pending_payment"), // pending_payment | active | void
    initialCents: integer("initial_cents").notNull(),
    balanceCents: integer("balance_cents").notNull().default(0),
    currency: text("currency").notNull().default("CAD"),
    purchaserCustomerId: text("purchaser_customer_id")
      .notNull()
      .references(() => customers.id),
    purchaserName: text("purchaser_name").notNull(),
    purchaserEmail: text("purchaser_email").notNull(),
    recipientName: text("recipient_name").notNull(),
    /** Null when the buyer is keeping the card to give in person. */
    recipientEmail: text("recipient_email"),
    message: text("message"),
    /** When the card is emailed to the recipient. Never before it is paid. */
    deliverAt: timestamp("deliver_at", { withTimezone: true }).notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    deliveryAttempts: integer("delivery_attempts").notNull().default(0),
    checkoutId: text("checkout_id").references((): AnyPgColumn => paymentCheckouts.id),
    termsVersion: text("terms_version").notNull().default(""),
    activatedAt: timestamp("activated_at", { withTimezone: true }),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidReason: text("void_reason"),
    voidedByStaffId: text("voided_by_staff_id").references(() => staffUsers.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("gift_cards_purchaser_idx").on(t.purchaserCustomerId),
    index("gift_cards_delivery_idx").on(t.status, t.deliverAt),
    index("gift_cards_purchaser_email_idx").on(t.purchaserEmail, t.createdAt),
  ],
);

/**
 * Every movement of a gift card's balance, signed: + issue, − redeem,
 * + refund (an invoice refunded back onto the card), ± adjust, − void.
 * A redemption or refund points at the payment row it mirrors, and that link
 * is unique, so one payment can never move a balance twice.
 */
export const giftCardEntries = pgTable(
  "gift_card_entries",
  {
    id: id(),
    giftCardId: text("gift_card_id")
      .notNull()
      .references(() => giftCards.id),
    kind: text("kind").notNull(), // issue | redeem | refund | adjust | void
    amountCents: integer("amount_cents").notNull(),
    balanceAfterCents: integer("balance_after_cents").notNull(),
    invoiceId: text("invoice_id").references(() => invoices.id),
    paymentId: text("payment_id").references(() => payments.id),
    staffId: text("staff_id").references(() => staffUsers.id),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [
    index("gift_card_entries_card_idx").on(t.giftCardId, t.createdAt),
    uniqueIndex("gift_card_entries_payment_uq").on(t.paymentId).where(sql`${t.paymentId} is not null`),
  ],
);

/* ------------------------------------------------------------------ */
/* Customer accounts                                                   */
/* ------------------------------------------------------------------ */

/**
 * A six-digit sign-in code sent to an email address or phone number. Only the
 * hash is stored. `contact` is normalized (lower-cased email, or bare phone
 * digits from src/lib/phone.ts) — the same keys the customer records are
 * matched on once the code is proved.
 */
export const customerLoginCodes = pgTable(
  "customer_login_codes",
  {
    id: id(),
    channel: text("channel").notNull(), // email | sms
    contact: text("contact").notNull(),
    codeHash: text("code_hash").notNull(),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("customer_login_codes_contact_idx").on(t.channel, t.contact, t.createdAt)],
);

/**
 * A signed-in customer. The session belongs to a PROVED CONTACT — an email
 * address or phone number the visitor showed they control — not to one
 * customer row, because the CRM holds duplicates and a person's history can be
 * split across them. Every customer record carrying that contact is theirs to
 * see, and nothing else.
 */
export const customerSessions = pgTable("customer_sessions", {
  id: id(),
  tokenHash: text("token_hash").notNull().unique(),
  channel: text("channel").notNull(), // email | sms
  contact: text("contact").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  createdAt: createdAt(),
});
