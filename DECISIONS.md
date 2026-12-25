# DECISIONS.md — Architecture Decision Log

Short log of consequential, potentially non-obvious decisions. Newest last.
Each is reversible unless noted; "revisit when" states the trigger.

## 1. Single Next.js app (no separate API service)
Public site, admin, customer access and API live in one Next.js App Router
deployment. Server actions for first-party forms; route handlers for webhooks
and file serving. Right-sized for a single-location business; avoids CORS,
auth duplication, and deploy orchestration.
**Revisit when:** a second client (mobile app, third-party integration) needs a
stable API surface → expose route-handler REST endpoints over the same libs.

## 2. PostgreSQL + Drizzle with committed SQL migrations
Real transactions are load-bearing (double-booking lock, financial writes).
Drizzle keeps the schema in TypeScript and generates reviewable SQL in
`drizzle/`. Local dev uses the Homebrew Postgres on socket `/tmp`.
**Revisit when:** choosing the production host (any managed Postgres ≥14 works).

## 3. Double-booking protection via bay-row `FOR UPDATE` locks
`createAppointment` locks all active bay rows, re-validates the slot from live
data, then inserts. This serializes bookings globally — deliberately coarse
and simple to reason about at 2-bay scale. UI availability is advisory only.
**Revisit when:** lock contention matters (many bays/locations) → move to an
exclusion constraint (`tstzrange` + GiST) or per-bay locking.

## 4. Text status columns + TypeScript unions instead of Postgres enums
Statuses/state machines live in `src/lib/types.ts` and are validated by Zod and
transition maps. Avoids ALTER TYPE migration friction while the model settles.
**Revisit when:** schema stabilizes post-launch; enums or CHECK constraints can
be added for DB-level integrity.

## 5. Prefixed app-generated ids (`cus_…`, `apt_…`)
Human-scannable in logs/URLs/support conversations; no DB sequence coupling;
generated via CSPRNG (100 bits).

## 6. Integer cents + basis-point rates; tax snapshotted at issue time
No floats in financial math. Estimates/invoices/appointments store the tax rate
used, so changing settings never rewrites history. **Not reversible cheaply —
treat as fixed.**

## 7. Sessions in the database, not JWTs
Staff sessions are hashed random tokens in `staff_sessions` — revocable
(deactivating staff kills access), auditable, no secret rotation dance.
Customer access uses the same pattern via `access_tokens` with narrow purposes.

## 8. Marketing-consent enforcement inside `sendMessage`
Callers cannot bypass consent by mistake: the messaging service checks
`customers.marketing_consent` for marketing-class kinds (incl. review requests
and maintenance reminders — conservative CASL-friendly reading) and records a
suppressed entry instead of sending. Operational messages always pass.

## 9. Photos private by default with a separate publication consent flag
`files.public_consent_at` + who recorded it. Gallery will only ever read files
where that consent exists. Serving goes through an authorized route handler.

## 10. Dev messaging/payment providers are in-process fakes
`sendMessage` logs to the communications table; payments table + webhook-event
dedupe are modelled but no provider is wired. Keeps dev free of credentials.
**Revisit when:** Phase 4/5 — add Stripe + Resend/Twilio adapters behind the
existing interfaces.

## 11. Availability = bay capacity (staff schedules modelled, not yet enforced)
Phase 1 availability is bay-count-based; staff schedules/skills tables exist
and the engine has the seam (`requiredSkills`) to add staff-shift filtering.
**Revisit when:** the business confirms staffing model (Phase 2/3).

## 12. Three-stage job pipeline; retired statuses mapped, never rewritten
Owner feedback: too many clicks between a vehicle arriving and leaving. The job
pipeline went from ten statuses to `checked_in → in_progress →
ready_for_pickup → completed`, and check-in now records arrival itself so a
confirmed appointment becomes a live job in one click. Inspection, QC and
additional-work approval keep their tables and screens but are optional side
activities, not stages — QC passes automatically at ready-for-pickup instead of
gating it behind ten checkboxes.

Because `jobs.status` is a text column (decision 4), the six retired values
(`inspection`, `awaiting_approval`, `ready`, `paused`, `quality_check`,
`correction_required`) needed no migration. Live rows are deliberately **not**
rewritten: `normalizeJobStatus` in `src/lib/job-status.ts` maps pre-work stages
to `checked_in` and mid-work stages to `in_progress` on read, so jobs that were
in flight when this shipped keep moving. A backfill is optional cleanup, not a
prerequisite.
**Revisit when:** no job row has held a retired status for a full service cycle
→ the backfill can run and `LEGACY_JOB_STATUS_MAP` can be deleted.

## 13. New-ownership content rule
No published years-in-business, inherited warranties, testimonials, or
historical claims anywhere. All such content is settings-driven or explicitly
marked as pending owner approval. **Fixed product rule, not a tech decision.**

## 14. Ad promotions: one offer, locked in cents, eligibility checked twice
The "10% off your first detail" ad applies itself — the code rides in the ad URL
(`/book?offer=CODE`), is captured by the existing attribution component so it
survives landing on the homepage first, and the customer never types anything.
Consequential choices:

- **One active promotion in `business_settings`** (jsonb, no migration), not a
  promotions table. Staff can change or kill the offer without a deploy.
- **Eligible services are an explicit opt-in list, failing closed.** An empty
  list discounts nothing. A category rule would have silently enrolled ceramic
  coating, tint and PPF the moment someone re-categorised a service.
- **The discount is locked in cents on `appointments.discount_cents`** and never
  recalculated; additional work approved at the shop is billed at full price.
  The percentage is deliberately *not* stored — storing a rate invites a later
  code path to recompute it. The label is snapshotted for the same reason
  `tax_label` is (decision 6).
- **A dedicated column, not a negative line item.** The estimate→appointment
  path uses a negative line, but a discount there would surface as *work* on the
  technician job sheet, the appointment services table and the deposit SMS.
- **"First-time" means first _fulfilled_ detail**: a prior appointment for an
  eligible service whose job reached ready-for-pickup/completed. A cancelled,
  no-show or still-upcoming booking does not consume the offer. A second guard
  blocks a customer who already holds an unfulfilled discounted booking, which
  is what stops three discounted bookings in one sitting.
- **Eligibility is re-checked inside the booking transaction**, after the
  existing bay/staff `FOR UPDATE` locks (decision 3). Those locks already
  serialize every booking, so the race needs no new lock. Losing the re-check
  rolls back the whole transaction — no appointment, no customer, no vehicle —
  and the customer confirms the corrected total on a second press.
- **No public "is this email a customer?" endpoint.** Warning a returning
  customer as they type would need an enumeration oracle; the two-phase confirm
  gives the same guarantee without one.
- **Codes are campaign-scoped** (`FIRST10AUG26`, never `FIRST10`). Claims persist
  in localStorage with no separate expiry, so changing the code is the real kill
  switch; re-using a retired one would honour stale claims.
- **The quote → estimate path enforces the same rules.** Staff may type any
  figure into the discount field, but the "Apply current offer" button re-checks
  eligibility server-side.

**Revisit when:** the business wants several offers at once, usage caps, or
per-campaign revenue reporting → promote the settings blob to a `promotions`
table and join `appointments.promo_code` for the breakdown.

## 15. Bookkeeping: expenses, monthly bills and a real P&L
The owners ran the shop's finances in an 11-tab Excel tracker alongside this
CRM. Revenue lived here; every cost lived there, so "what did I make this
month" could not be answered without the spreadsheet. `BUILD.md` §10 put
payroll and full bookkeeping out of scope; that call is now reversed for the
cost side, deliberately and in stages (expenses first, labour and payroll next).

- **`expenses` is a ledger, not a document.** Unlike invoices and payments,
  deleting an expense is a real `DELETE`. It is internal bookkeeping, not
  something issued to a customer, and the owners expect a mistyped row to
  disappear as it would in a spreadsheet. The whole row is written to
  `audit_log.before` first, so the ledger stays reconstructible.
- **Recurring bills become real expense rows.** In the sheet they were phantom
  formula cells you could not mark paid or reconcile. A generator inside the
  existing `/api/cron/tick` creates them, which is why the P&L never adds bills
  separately — they are already in the expense total.
- **Idempotency is a database guarantee, not a code convention.**
  `expenses_recurring_period_uq` on (`recurring_bill_id`, `period_month`) means
  the hourly tick creates a month's bills once and two racing app instances
  produce one row. Hand-entered expenses leave both columns NULL, and Postgres
  treats NULLs as distinct, so they never collide.
- **Seeded bills ship INACTIVE.** Their amounts came from the tracker and are
  samples. Generating real expense rows from an unconfirmed figure would invent
  financial history, so nothing is recorded until the owner confirms an amount
  and switches the bill on.
- **Months are business-local `YYYY-MM` text, not dates.** A bill belongs to a
  calendar month, not an instant, so there is no timezone to get wrong.
  Zero-padded keys also sort lexicographically in chronological order, which is
  what makes `dueRecurringBills` a string comparison with no date parsing.
- **Mixed basis, stated on the screen.** Sales accrue on invoices issued — the
  same set `summarizeTax` builds an HST return from, so the P&L and the tax
  report can never disagree. Expenses count on the date paid. This is what the
  spreadsheet did and how a small business actually files.
- **Calendar periods live beside the rolling windows.** `getReportWindow`
  (7/30/90 days) is unchanged; `getPeriodWindow` adds months, quarters and years
  because that is what a tax return and a bank statement are built from. Both
  ends stay true local midnight across a DST change.
- **Cost data is owner/manager/accountant only** via a new `manage_expenses`
  permission. Reception and technicians reach the dashboard, so the money strip
  and the bills card are gated inside the page, not merely hidden from the nav.

**Revisit when:** ~~Release 2 adds `timesheets` and staff pay rates~~ — done,
see #17. `expense_categories.is_payroll` now drives the payroll balance it was
added for.

## 16. Numbers are exempt from the CSV formula guard
`csvCell` prefixed anything starting with `-` with an apostrophe to defuse
spreadsheet formula injection. That also caught every negative money figure: a
refund exported as `'-30.00`, which Excel imports as **text**, so the
accountant's column silently stopped summing. Values matching `-?\d+(\.\d+)?`
now pass through unescaped — a plain decimal cannot be a formula — while
`-2+3+cmd` and `=cmd|calc` are still escaped. Both cases are pinned by tests in
`tests/reporting-export.test.ts`.

## 17. Labour: frozen per-day pay, and salary that accrues on the calendar
Release 2 folds the tracker's `Worker Hours` and `Payroll Payout` tabs into the
CRM. `BUILD.md` §10 had put payroll out of scope; that call is now reversed,
completing the reversal begun in #15.

- **Time is stored as integer minutes, not decimal hours.** The spec asked for
  `decimal(5,2)`, but #6 keeps floats out of financial math and the codebase
  already counts working time in minutes (`durationMin`). Hours are a display
  format; `formatMinutesAsHours` is the only place they exist.
- **Per-day pay is computed at save time and frozen** into
  `timesheets.pay_earned_cents`, the same discipline invoices use for prices
  (#6). A raise in October cannot rewrite what someone earned in September, and
  the week grid deliberately submits only the cells that changed so re-saving a
  week never re-freezes settled days at today's rate.
- **A monthly salary accrues per calendar month, independent of activity.** The
  spreadsheet's `Monthly Summary!B36` posted the whole salary if any single row
  existed for the month, so one job logged on the 2nd accrued $3,000 and a
  month with nothing written down accrued nothing. A salary is owed for the
  month either way. This is one of the two divergences the parallel run should
  expect, and the CRM is the one that is right.
- **Earned and paid stay two independent records.** Earned comes from
  timesheets and salaries; paid comes from `expenses` in a category flagged
  `is_payroll`. Nothing writes one from the other — the report exists precisely
  to show where they disagree. "Record payout" therefore calls the ordinary
  `createExpenseAction` rather than opening a second expense-insert path, so a
  payout is audited, exportable and inside the P&L like any other payment.
- **Payroll is matched on `staff_user_id`, never on a name.** The sheet matched
  a name typed into "Paid To", where one typo silently broke the balance. A
  payroll expense that names nobody is surfaced as an explicit
  `unassignedPaidCents` warning rather than being dropped from the total.
- **`computePayroll` returns lines and derives the totals from them**, instead
  of extending `computeProfitAndLoss` as the handoff sketched. Salary accrual
  needs the staff table and the period's month count, neither of which that
  function receives, and summing the lines makes it impossible for the per-person
  table and the variance under the P&L to disagree.
- **A work day is noon business-local**, matching `expenses.expense_date`. That
  makes the day deterministic, which is what lets
  `UNIQUE (staff_user_id, work_date)` actually mean "one row per person per
  day" — a week grid saved twice from two phones upserts instead of
  double-counting. Bare calendar arithmetic (`addDaysISO`) stays in UTC so a
  week does not gain or lose a day at a DST change.
- **Hours entry is `manage_timesheets` (owner, manager)**, not `manage_expenses`.
  The grid displays what everyone earned, so it is pay data; but entering hours
  is a daily shop-floor task and an accountant has no reason to do it. Letting a
  technician log *their own* hours needs an own-row-only gate and is deliberately
  not built — hiding a button is never the security boundary (#4 of the
  conventions in BUILD.md).

**Revisit when:** a technician needs to log their own hours, or the owners want
overtime rules, statutory holiday pay or source deductions — none of which the
tracker had and none of which are modelled here.

## 18. Payment-method tax: the shop's rule, implemented literally and recorded

**Context.** The owners' tracker prices every package tax-exclusive and adds tax
only for some payment methods: cash and Interac e-transfer are recorded with no
tax; credit and cheque add HST. Package #2 on a sedan is therefore $175.00 cash
and $197.75 card. Confirmed with the owner on 2026-08-18, along with the reading
that "Interac" means e-transfer, **not** Interac debit at the terminal — a card
terminal is credit.

**Decision.** Implemented exactly as written, with the disagreement recorded
rather than resolved in code.

- **This understates HST collected, and we said so.** The business is an HST
  registrant (`707187431RT0001`), and a registrant owes HST on every taxable
  supply regardless of how the customer pays. That was raised with the owner
  explicitly; they chose the literal reading of the tracker. It is their call
  and their filing. Nobody should quietly "fix" `PAYMENT_METHOD_TAXABLE` to
  tax-inclusive later — raise it with the owner instead. The tax report carries
  the spec's §4.5 footnote for whoever files the return, and that footnote is
  not decoration.
- **`invoices.tax_treatment` + `quoted_payment_method` make a restatement a
  query.** `tax_treatment` says what the document did (`added` | `none`);
  `quoted_payment_method` says whether a payment method is *why*. The sales to
  restate are `tax_treatment = 'none' AND quoted_payment_method IS NOT NULL` —
  a `WHERE` clause, not a year of re-entry, and it does not collide with the
  ordinary staff exemptions (out-of-province, exempt organisation) that leave
  `quoted_payment_method` NULL.
- **The choice lands where the shop actually learns the answer: recording the
  payment.** It shipped on invoice creation first — a required "How will they
  pay?" selector on all three paths — and that was wrong, because *the shop does
  not know*. The owners raise an invoice, send it, and find out how it is being
  settled when the customer settles it. Asking at creation forced staff to guess,
  and a guess written into a tax document is worse than no answer at all. So the
  invoice is raised **with tax**, and `resolvePaymentTax` in `recordPaymentAction`
  lets the **first payment** settle it: cash or e-transfer strips the tax and
  re-prices the document, card or cheque leaves it as issued, and either way the
  method is stamped so `paymentMethodConflict` can hold it steady afterwards.
- **The re-price is `total − tax`, not a recomputation from line items.** The two
  agree on every invoice the app can raise, but only subtraction is safe on one
  whose lines are missing — recomputing there would write a $0.00 total onto a
  real financial document. A test pins it.
- **The balance is checked against the re-priced total, before anything is
  written.** Tendering the taxed figure in cash is refused outright rather than
  stripping the tax and then rejecting the payment that caused it, which would
  leave the invoice re-priced by a payment that never happened.
- **A staff exemption outranks the payment-method rule.** An out-of-province
  customer paying by card is exempt for a reason that has nothing to do with
  payment; `resolveInvoiceTax` keeps their reason and leaves
  `quoted_payment_method` NULL.
- **A second payment cannot flip the answer.** Once one payment has settled the
  treatment, the opposite method is refused: the customer has already paid part
  of a total computed the other way, and re-pricing underneath them is worse
  than the inconsistency it fixes. Online card checkout is likewise refused on
  an invoice a cash payment has already stripped — in `claimInvoiceCheckout`,
  inside the row lock, because hiding the pay button is never the boundary.
- **An invoice already part-paid is never re-priced**, which is also what makes
  this safe for anything caught mid-payment by the release: those rows have
  `quoted_payment_method` NULL and a payment against them, so they simply carry
  on under the rate they were issued at.
- **The customer's copy does NOT show the cash price**, and briefly did, which
  was wrong. A cash sale is invoiced for the shop's records and **never sent**;
  every invoice that reaches a customer is therefore one being settled by card,
  cheque or online. Telling that customer they could have had 13% off is an odd
  thing for a bill to say, and it would invite a renegotiation at the moment of
  payment. The two prices belong on the public service pages, where quoting
  happens. The invoice is the bill for the method already agreed.
- **This deliberately breaks the appointment↔invoice reconciliation of #14.** An
  appointment snapshots a tax-added total at booking, and a cash job now invoices
  for less than the appointment quoted. That is the price of the rule, not a
  bug. The booking wizard still quotes tax-added as the conservative default and
  shows the cash figure alongside it; the invoice remains the tax document.
- **A staff exemption still outranks all of it** and binds no method, so
  `quoted_payment_method` stays NULL and the restatement query keeps pointing at
  payment-method sales only.
- **`setInvoiceTaxExemptAction` keeps the two columns honest**, moving
  `tax_treatment` with the exemption and clearing `quoted_payment_method` — a
  manual exemption is a different reason, and leaving the old method there would
  go on blocking payments under a rule that no longer applies.

**Also in this release, and much smaller:** an optional `discount_reason` shown
on the invoice when staff fill it in, and a "needs attention" card on Home
listing cars handed back but never invoiced. The card links to the record and
empties as the work is done, and nothing is ever auto-corrected.

**The discount reason was required for about an hour, and that was wrong.** Spec
§5 asked for it and the handoff repeated it, so it shipped as a blocking field
plus an attention rule for discounts that lacked one. The owner's answer on
seeing it was immediate: *we don't need a reason for a discount.* Two things
were wrong with it.

- **It blocked the counter on a fact nobody records.** The shop discounts for
  reasons that live in the conversation, not the ledger. Making an invoice
  un-raisable until someone types a story is a tax on the till, and staff under
  pressure would have typed "discount".
- **The attention rule could not be emptied.** It was bounded to 90 days, and I
  wrote in the code that this stopped it filling with pre-Release-3 invoices.
  That reasoning was simply wrong: the bound excludes rows *older* than 90 days,
  so every discounted invoice from the previous quarter qualified — ten of them,
  none of which could ever have carried a reason, because the column did not
  exist when they were raised. **A queue that cannot be emptied teaches people to
  ignore the queue**, which costs more than the rule was ever worth. The
  uninvoiced-car rule is kept because it *can* be cleared, by invoicing the car.

The column stays — it is written when someone chooses to fill it in, the
job-derived paths still record the promo that produced the discount, and
`summarizeDiscounts` already reports the totals for anyone who wants to look.

**Phone normalization is staff-side only.** `customers.phone_normalized` is bare
digits with a leading North American `1` dropped, written on every customer
write path and backfilled in `0008`. The index is **non-unique** on purpose:
live data already contains duplicates, and a unique constraint would have failed
the migration against production. Staff search matches it, and the customer list
flags numbers held by more than one record as a prompt for a human to merge.
`createBooking` writes it and deliberately does **not** read it — matching a
public booking to an existing customer by phone number is the customer
enumeration oracle #14 already refused, and Release 3 does not reopen it.
Deduplication and any unique constraint are a separate, owner-reviewed exercise.

**Revisit when:** the owner's accountant rules on the cash/Interac treatment (the
restatement query above is the first step), or the shop wants to dedupe the
customer table for real.

## 19. Custom appointment lines: staff price the work the catalog cannot
A booking may now carry hand-typed lines — a ceramic coating, paint correction,
anything quoted at the counter — instead of, or alongside, catalog packages.
`priceBooking` gained an optional `customLines` argument and its "select at
least one service" rule became "at least one line", so a coating-only booking is
possible with no package attached.

- **No migration.** `appointment_services` already allows a null `service_id`
  with a free-text description and its own price and duration; approved-estimate
  conversion has written lines that way since Phase 2. Custom lines therefore
  reach the invoice for free — `createInvoiceFromJobAction` copies those rows
  without caring where they came from.
- **The price is trusted because staff typed it.** That is the whole point, and
  it matches the custom lines the manual invoice builder already accepts. The
  guard is the actor, not the value: `customLines` is only ever passed from
  behind `manage_bookings`, and the public booking schema is a plain `z.object`
  that strips the key and still requires `serviceIds.min(1)`.
- **Duration is per line and mandatory in effect.** The scheduler books real
  chair time, so a coating that takes four hours must hold the bay for four
  hours. A catalog service brings its own duration; an all-custom booking has
  one only if staff type it, and both the slot lookup and the create action
  refuse a zero-length booking rather than reserving nothing.
- **Add-ons stay tied to a catalog service.** An all-custom booking gets no
  add-ons; the extra goes in a second custom line with its own price. The
  alternative — unlocking every add-on whenever a custom line exists — was
  considered and rejected by the owner as a needless second way to do the same
  thing. Custom lines are unlimited, so nothing is unreachable.
- **Custom lines carry no deposit and no promotion.** Deposits are a per-service
  catalog setting, so a booking made only of custom lines is confirmed outright
  rather than sitting in `deposit_required`. They are appended after the catalog
  lines so the deposit loop still walks only real services, and a promotion —
  which matches on `service_id` — can never reach a hand-priced line.

**Revisit when:** the shop wants a deposit on coating work. That needs a deposit
field on the custom line itself, since there is no catalog row to configure.

## 20. Marketing outreach is a campaign engine, not a second messaging system
Fleet prospecting (SMS and email) runs through the same `sendMessage` as every
other message, so the consent gate in #8 covers it by construction. What is new
is a campaign around it: `outreach_campaigns` holds the wording, and
`outreach_recipients` holds the list with the destination and merge values
**snapshotted at queue time** — editing a lead later must not change what we can
show was sent.

The decisions inside it that would not be obvious from the code alone:

- **Contacts are leads, not customers.** A card collected at a depot is somebody
  we might do business with, and the existing lead → customer conversion is
  already the path for when they say yes. This is why #8's gate was widened to
  accept a consented **lead**, which it previously rejected outright.
- **Opt-outs are keyed on the destination, not the person.** A consent flag on a
  lead cannot stop the next campaign when the same number comes back through the
  booking form as a fresh record. `marketing_suppressions` is keyed on the
  normalized destination, so an opt-out survives re-entry, duplicate records, and
  conversion — and binds the *other* channel too. Both the send path and the
  inbound webhook normalize through one function, because a mismatch there would
  file an opt-out that never matches anything and looks like it worked.
- **Never twice, across campaigns.** A unique index on
  `(campaign_id, destination_normalized)` collapses the same number entered
  twice; a send-time check against `sent` rows in *other* campaigns is what makes
  "don't text the same person twice" hold account-wide. `allow_recontact` opts
  out of the second check deliberately and is off by default.
- **Claim, then send.** Rows are flipped to `claimed` in a short transaction with
  `SKIP LOCKED`, and the provider calls happen outside it. Holding row locks
  across ten HTTP calls would pin a production connection for seconds, and a
  rollback *after* Twilio accepted a message would lose the record of a text
  already on its way. A row stuck in `claimed` means a crash mid-batch and is
  never retried automatically.
- **Batches, with no "send all" button.** `MAX_BATCH_SIZE` is 25 and the default
  is 5, so a mistake in the wording costs five messages you can read and stop.
- **CASL is enforced by the system, not by the person typing.** The email
  identity block and unsubscribe link are appended at send time rather than
  trusted to the campaign body; SMS bodies are rejected without an opt-out
  instruction. Sending is blocked outside 9am–8pm business-local.
- **The unsubscribe link acts on POST only.** Mail scanners and link-preview
  bots follow every URL in an email; a GET that unsubscribes would opt people out
  who never clicked. The token is an HMAC over the recipient row id, so no
  address appears in a URL and there is no expiry to get wrong.
- **START lifts the block but does not restore consent.** "You may text me
  again" is not "I consent to marketing"; a person has to re-record a basis.

**Revisit when:** volume outgrows hand-driven batches. The next step is a queue
worker over the same `pending` rows — the claim/send split already supports it —
plus Twilio delivery-status callbacks, which would replace "accepted by the
provider" with "delivered to the handset".

## 21. Counter revisions: rewrite the booking, not the invoice
A customer who books Package 2 online and takes Package 3 at the shop had no
path through the system. `appointment_services` was written by
`createAppointment` and by nothing else, so an upgrade had to be billed as a
bolt-on "additional work" line and a downgrade had no path at all short of
cancelling the invoice and hand-typing a new one — which silently dropped the
job link, the deposit and the promo provenance.

- **The booking is rewritten, not adjusted.** The invoice should read
  "Package 3", not "Package 2 + upgrade to Package 3". An adjustment layer would
  have produced a second source of truth about what the customer bought and left
  the technician's job sheet disagreeing with the bill.
- **What was booked survives in two places.** The audit log holds the full
  before/after lines; `appointments.original_subtotal_cents` holds the first
  subtotal, because reporting cannot practically join the audit log and "the ad
  sold a $175 package — what did the counter actually sell?" is the entire point
  of storing `promo_code`. Both columns are nullable and unbackfilled.
- **The discount is re-applied by default — a narrow exception to #14.** That
  rule stops *incidental* code paths from recomputing a stored figure. Here a
  staff member is knowingly re-pricing a sale that changed, and their choice
  (re-apply / keep as goodwill / remove) plus a mandatory reason is written to
  `invoices.discount_reason` and the audit log. Re-applying gives the same
  percentage of the new price; a package that is not on the offer drops to nil
  rather than silently carrying a discount the ad never promised.
- **Promotion eligibility is deliberately NOT re-checked.**
  `isFirstTimeDetailCustomer` fails anyone already holding an unfulfilled
  discounted booking — which this customer does, because of the very booking
  being revised. Re-running it would strip the discount from every revision.
- **A longer job warns, it does not block.** Whether to take the money and run
  late is the shop's call. A downgrade shortens the job and is applied silently.
- **`isJobOpenForRepricing`, not `isJobOpenForSideWork`.** Side work closes at
  `in_progress`, but an invoice only exists from `ready_for_pickup`. Reusing the
  side-work gate made the draft-invoice rebuild unreachable — caught by a test,
  not by review.
- **The appointment gate is `converted`, and that is the whole point.** Checking
  a car in stamps the appointment `converted`, so every customer at the counter
  is in that state. The first cut of the set was written from the status list
  rather than from `checkInAppointmentAction` and left it out, which shipped a
  feature that refused the exact case it existed for. Every test set the status
  by hand, so nothing caught it; there is now one that goes through check-in.
- **A visit that is over can still be corrected until the money settles.** The
  stage is not the guard — the invoice is. Repricing only ever rewrites a DRAFT
  invoice, and any payment moves an invoice off draft, so a settled sale is
  refused on those grounds. This matters because the most common correction of
  all is a car handed back, invoiced at end of day from stale booked lines, and
  only then noticed. Gating that on job stage left no way to fix an invoice
  nobody had paid. Bay-overlap checking is skipped once the job is complete:
  the car has left, so the bay time is history.
- **Cancelling an invoice releases its jobs.** `cancelInvoiceAction` used to
  update only the invoice row, leaving `jobs.invoice_id` set and the
  `invoice_jobs` row in place — and since `invoice_jobs_job_uq` is unique on
  `job_id` and `createInvoiceFromJobAction` refuses a job that already has an
  invoice, a cancelled job-derived invoice could never be replaced. "Cancel and
  re-issue" was a dead end that pushed staff into a manual invoice, dropping the
  job link, the deposit application and the promo provenance. Cancelling now
  clears both. The cancelled document keeps its number and its line items: it
  stays readable history, and only its CLAIM on the job is released.
- **A paid invoice is still refused, with different advice.** Cancelling is
  refused there too, so the message says to refund it or bill the difference
  separately rather than pointing at a cancel that will not work.
- **A draft invoice is rewritten in place, keeping its number**, its
  `invoice_jobs` row and its deposit. Anything already sent is refused: rewriting
  a document the customer has been emailed is not something to do quietly.
- **The deposit is never re-based, and the overhang is not silently swallowed.**
  A downgrade can leave the deposit larger than the new total;
  `createInvoiceFromJobAction` caps what it applies, so without surfacing it the
  difference would vanish from every screen. It is derived, shown on the
  appointment and the invoice, and joins the needs-attention queue.
- **The deposit refund goes against the APPOINTMENT, not the invoice.** A
  deposit payment row carries `appointment_id` with a null `invoice_id` and
  reaches the invoice only through `depositAppliedCents` inside
  `summarizePayments`. A refund row written against the invoice would push
  `netPaidCents` below the total and flip a fully-settled invoice back to
  `partially_paid`, chasing the customer for money they do not owe.
- **Nothing here touches the payment-method tax path** (#18). Revision and
  payment-method settlement stay independent: the invoice is still raised with
  tax and the first payment still settles it. The order at the counter is
  revise, then take payment — once a payment lands the invoice is no longer a
  draft and the packages can no longer be changed.

**Revisit when:** the shop needs to correct an invoice that has already been
PAID. That needs a real credit note — a negative document referencing the
original number, so HST already reported is reversed on the record rather than
by editing history — and, given the payment-method rule above, the accountant's
view on how that reversal is reported. Deliberately not improvised here.

## 22. Invoicing a visit that was never checked in: record the job, don't re-parent the invoice
The shop finishes cars two ways. "Check In Vehicle" creates a job and stamps the
appointment `converted`, and the job screen invoices from it. But the path
actually used in production — "Mark Arrived", then "Mark Completed" — creates no
job at all, and since an invoice hangs off `jobs`, that path could not bill
anyone. Staff were pushed into `/admin/invoices/new`, a blank form that drops the
deposit, the promo provenance and any link back to the booking: exactly the
failure mode #21 was written to close, reached through a different door.

- **The missing job is written, rather than teaching invoices about
  appointments.** Adding `invoices.appointment_id` would have meant a second
  parent for an invoice, a second uniqueness rule to keep "one invoice per
  visit" true, and a second copy of the deposit/discount/promo/tax logic. The
  car really was detailed, so the job row is not a fiction — it is the record
  nobody wrote. `invoice_jobs_job_uq` then keeps enforcing one invoice per visit
  for free.
- **Everything downstream starts seeing these visits, which is the point.** The
  needs-attention "handed back but never invoiced" card, the lead funnel's
  completed-job count, and maintenance reminders all key off `jobs`, and all of
  them were blind to half the shop's work.
- **`buildInvoiceForJob` is shared, not copied.** Both entry points run the same
  money path; the audit row records which one raised it. A second copy is
  precisely the drift that once re-billed a discounted booking at full price.
- **The job is dated to the visit, not to the paperwork.** `completed_at` is the
  appointment's `ends_at`, because maintenance reminders count months from the
  visit. Stamping it `now` would push every future reminder late by however long
  the invoice sat unraised.
- **Back-filling old paperwork must not send mail.** A visit older than
  `maintenanceReminderMonths` would be due the instant its job row appears, and
  the next cron tick would text the customer "time for your next detail?" about
  a car they brought in months ago. Such a job is created with
  `maintenance_reminder_sent_at` already stamped, and the audit row records the
  suppression.
- **The appointment stays `completed`.** It is not moved to `converted`: the
  status describes the visit, and the visit is over. Only `jobs.id` is written
  onto it, which is how the screen finds the invoice it produced.
- **Nothing here asks about tax or payment method** (#18). The invoice is raised
  with tax and the first payment settles it. A tax choice on this screen would
  be a second way to zero HST that does not populate `quoted_payment_method`,
  and `tax_treatment = 'none' AND quoted_payment_method IS NOT NULL` would
  quietly stop being the complete restatement.
- **Changing what is billed still happens on the appointment** (#21). The panel
  has no line editor: "Change packages" rewrites the booking and its draft
  invoice together, so the two can never disagree. An editor inside the invoice
  flow would be a second source of truth about what the customer bought, and
  would have to re-derive duration, bay overlap and the deposit overhang that
  `reviseAppointmentLines` already handles. The appointment screen's revise gate
  had also drifted out of step with the server's `REVISABLE` set, hiding the
  panel on exactly the `completed` visits #21 widened it for; the two now match.

**Revisit when:** the shop wants to invoice a walk-in that never had an
appointment at all. That is still the manual builder, and it still drops the
deposit and promo columns because there was never a booking to carry them from.

## 23. Expense receipts reuse `files`, but not `/api/files/[id]`
An expense had a number and no paper. Receipts now hang off the existing `files`
table with `entity_type = 'expense'` — that column is free text by design (see
the table's own note), so a new kind of attachment needs no migration, which
matters because staging shares the production database and only additive
changes are safe there.

- **A separate serving route, gated on `manage_expenses`.** Reusing
  `/api/files/[id]` was the obvious move and the wrong one: it gates on
  `view_private_files`, which is held by reception and technicians — the two
  roles deliberately excluded from `manage_expenses` so they cannot see what the
  business pays — and is NOT held by the accountant, who enters expenses for a
  living. The same route would have leaked cost data downward and locked out the
  one person who needs it. `/api/expense-receipts/[id]` also filters on
  `entity_type`, so it can only ever return a receipt, never a customer's
  before-and-after photos.
- **PDFs are receipts too.** A hydro bill or supplier invoice arrives as a PDF
  far more often than as a photo. An images-only feature would have sent the
  owner back to a folder on the desktop, which is the failure this replaces.
- **Deleting an expense takes its receipts with it,** storage keys recorded in
  `audit_log.before` first. An expense is a real DELETE (#15); leaving the
  paperwork orphaned would have made that deletion only half true. `files` rows
  are always deleted through an `entity_type = 'expense'` filter, and
  `deletePrivateFile` only ever receives keys read out of those rows, so this
  path structurally cannot reach a customer's job photos.
- **A failed upload never rolls back the expense.** The row saves first and the
  files attach after, so a flaky connection loses an attachment, not the entry.
  The form keeps the staged files so the owner can simply press save again.

**Revisit when:** a receipt needs to be readable by the customer, or expenses
need to be entered from a phone camera in one tap. Both mean a real upload
pipeline (thumbnails, OCR, direct-to-storage) rather than a form post.

## 24. Correcting the vehicle a booking was priced from
The public booking form asks the customer to pick their own vehicle size, and
they get it wrong — a large SUV booked as a sedan is *priced* as a sedan,
because package prices come from `service_vehicle_adjustments` keyed on that
category. The only fix was to edit the vehicle on the customer record, which
corrected the CRM and left the booking priced at the old size.

- **One action does both halves.** `updateAppointmentVehicleAction` fixes the
  car (or points the booking at a different one of the customer's cars) and, if
  that changes the pricing size, re-prices the SAME selection through
  `priceBooking` → `reviseAppointmentLines`. Which packages the customer chose
  is untouched; changing that is still "Change packages" (#21). One re-pricing
  path, not a second copy of the money logic.
- **The re-price runs BEFORE the vehicle row is written.** The bay-overlap
  warning is a two-press flow. Had the vehicle been saved on the first press,
  the second press would have compared the new size against itself, found
  nothing changed, and skipped the very re-pricing being confirmed.
- **A settled sale is corrected but not re-priced.** If the invoice has been
  sent or paid, the vehicle still saves — the car really is an SUV — and the
  prices are left alone with a message naming the invoice. Silently rewriting a
  document the customer has seen is the thing #21 refuses to do; the
  alternative, refusing the correction outright, would leave "Sedan" on an SUV
  forever. The same applies when a package has since been retired and can no
  longer be quoted: the correction lands, the money does not move, and the
  reason is shown rather than swallowed.
- **A vehicle swap drags the job and the DRAFT invoice with it.** Both carry
  their own `vehicle_id`; left behind, an invoice would go out describing a car
  that was never here. A non-draft invoice is deliberately not touched.
- **`REVISABLE` is exported rather than copied.** Three screens were about to
  hold their own copy of the re-pricing gate, and the last time that happened
  the lists drifted and hid the panel on exactly the visits the server had been
  widened to allow (#22). `isRevisableAppointmentStatus` is the one list.

### Adding a customer or a vehicle without leaving the screen
The invoice builder's "add the customer first" was a link to a list with a
button on it, and then a manual walk back to the half-built invoice. It now
opens the form directly (`?new=1`) and returns with the customer selected
(`?next=`, restricted to `/admin/` paths so it cannot become an open redirect).
The vehicle dropdown grew an "Add vehicle" dialog that goes through the existing
`addCustomerVehicleAction` — so the gate stays `manage_customers`, and an
accountant raising an invoice is told they cannot edit the CRM rather than
having this screen quietly widen what their role can do.

**Revisit when:** the shop wants to correct the vehicle on a sale that has
already been paid and have the money follow. That is a credit note (#21), not an
edit.

## 25. Ceramic protection and ceramic coating are two products, priced by the ordinary catalogue
Ceramic coating was quote-only (`inspection_required`, no price), so every
enquiry became a manual quote. It is now priced and bookable — but the owner
sells *two* ceramic things, and the expensive way to get this wrong is to blur
them. **Ceramic protection** is a single layer of ceramic protection.
**Ceramic coating** is the premium service, in three packages. They are never
described, priced or labelled interchangeably, and the discounted add-on figure
is never allowed to read as the price of a coating.

- **No second pricing system.** All five products are ordinary `services` /
  `addons` rows with `service_vehicle_adjustments`, priced by `priceBooking`
  like every other package. `src/lib/ceramic.ts` holds only what a price column
  cannot: which slugs are ceramic, the editorial content, and the disclaimer.
  Every price on the ceramic pages is read from the catalogue per request, so
  Admin → Services still moves them without a deploy.
- **Repriced 2026-09-16** (`drizzle/0026`): standalone $199/$229 → **$149/$199**
  sedan/large, add-on $120/$199 → **$99/$129**. The shape mattered more than the
  amounts — the add-on's large-vehicle price used to land exactly on the
  standalone large price ($199), so for an SUV "cheaper with a detail" was not
  true, while every page said it was. It is now cheaper in every category. The
  figures live only in the catalogue and in the `/services/ceramic-protection`
  meta description; comments that used to quote $120 now name the rule instead,
  because that number has gone stale twice.
- **The add-on rule is a foreign key, not a UI rule.** Ceramic protection at the
  discounted price is an add-on linked *only* to Ultimate Detail. `priceBooking`
  already refuses an add-on that is not linked to a selected service, so the
  qualification is enforced server-side and a hand-written URL cannot buy it
  alone. The standalone service is a separate row at its own higher price.
  Changing service in the wizard keeps the add-ons the new service still offers
  and *announces* the ones it dropped, rather than silently shrinking the total.
- **Add-ons gained vehicle-size pricing** (`addon_vehicle_adjustments`), because
  ceramic protection costs more on an SUV whether or not it is bought with a
  detail. Deliberately the same shape as `service_vehicle_adjustments` so one
  rule — base plus category delta — still explains every price on the site, and
  editable in the same admin control.
- **Durations are capped by the working day, not by the work.** The slot engine
  requires setup + work + cleanup to fit between opening and closing, so a
  service over 450 minutes is offered *no times at all* — which reads to a
  customer as "never available". Crystal 300, Pro 420, Max 450: Max therefore
  offers exactly one start per day, which is the honest answer for a full-day
  job. This is why the retired 480-minute ceramic coating could never have been
  booked even if it had carried a price.
- **Paint correction is never folded into a coating price.** The displayed price
  covers the coating for the chosen vehicle category; condition-dependent prep
  goes through the existing additional-work approval flow. The disclaimer sits
  next to the estimate in the booking summary, not buried in an FAQ.
- **Only ceramic-relevant extras.** The interior extras (pet hair, salt stains)
  and the wax are linked to the detailing packages only. The seed used to
  link every add-on to every bookable service, which would have offered pet-hair
  removal on a $1,399 coating.
- **The old `ceramic-coating` service row is deactivated, not deleted** — past
  appointments and invoices reference it, and `resolveCatalogPrices` reads
  inactive services so that history still prices. `/services/ceramic-coating` is
  now a hand-written hub comparing the three packages, and static routes win
  over `/services/[slug]`.
- **Ads deep-link into a configured cart.** `/book?service=…&addon=…` (add-ons
  gained a `slug` for this) lands a campaign on a ready-made booking. It is only
  a suggestion — the add-on is applied only if the chosen service offers it — so
  a stale ad URL lands on a valid cart instead of one the server would reject.

**Revisit when:** a coating genuinely needs to occupy the bay for more than one
working day. That is multi-day scheduling, not a longer `base_duration_min`.

## 26. Listed prices are tax-exclusive, and a page that has nothing to show is absent
A round of owner corrections that mostly pull in one direction: the site should
state the price the shop actually quotes, and should not fill space with
scaffolding for content that does not exist yet.

- **Every public price is now tax-exclusive.** `withTaxCents` has left the
  public pages entirely — the home page, `/services`, both ceramic pages and
  `/services/[slug]`, including their `schema.org` `Offer` prices. Tax is added
  once, in the cart: the booking wizard's live estimate already showed
  subtotal → tax → total, and that is now the only place the customer sees a
  tax-added figure. The reason is not cosmetic — cash and Interac sales charge
  no tax at all (#8), so a tax-inclusive list price was wrong for a large share
  of sales and right for none of them. `withTaxCents` itself stays, because
  `dualPriceLabel` still needs it.
- **Commercial vehicles are quoted, never priced.** `QUOTE_ONLY_VEHICLE_CATEGORIES`
  in `src/lib/types.ts` is read by both the public price tables (which render
  "By quote" for that row) and the public booking actions (which refuse the
  category outright). It lives in `types.ts` rather than in a page because the
  failure we are avoiding is the two disagreeing: a table saying "By quote"
  beside a wizard happily charging sedan-plus-a-delta. Staff booking and
  invoicing are untouched — pricing commercial work by hand is the point.
- **Ceramic protection's large-vehicle delta is $30, not $100** — $199 sedan,
  $229 SUV/truck/van. Corrected by migration as a delta, for the same reason as
  #25's Crystal correction. The standalone price still sits above the qualified
  add-on price ($199 on a large vehicle), so the Ultimate Detail condition keeps
  meaning something.
- **Pro is the recommended coating package**, flagged once in `COATING_PACKAGES`
  and rendered as a lifted, outlined card rather than a bare badge — a badge
  beside two visually identical cards reads as decoration. Pro and Max both
  list Carfax vehicle history registration. A test pins that exactly one package
  is flagged and that it is the middle one, because the highlight is positional.
- **The Results surface only exists once something is published.** No published
  case study means no nav link, no `/results` page (it 404s), no sitemap entry,
  and no "View real results" chips on the service pages; the home page's results
  band is gated on there being consent-approved photos. Publishing in
  Admin → Results IS the switch — there is no separate flag to forget to flip —
  and `hasPublishedResults()` asks the same question the page's own query asks,
  so a story that would not render can never light up the link. The three-step
  "here is how publishing will work" placeholder is gone: that was a note to
  ourselves rendered at customers, and it made a working site look unfinished.
- **The services dropdown closes like a menu.** It was a bare `<details>`, which
  only closes when you click the summary a second time, so the panel followed
  the customer around the page. It is now a small client component that closes
  on pointer leave, outside click, Escape, blur-out and navigation.
- **Saturday is 9am–6pm**, corrected by migration for open Saturdays only, so a
  shop that has since closed Saturdays in Admin stays closed. Both ends are set
  rather than the one that looked wrong in the seed: the live row had already
  been edited in Admin, so a migration written against the seed's values moved
  nothing. Check the row, not the seed, before writing a data migration.

**Revisit when:** the shop starts quoting commercial work from a rate card. That
is a second price list keyed by vehicle class, not a delta on the sedan price.

## 27. A ceramic coating is booked by date; the shop owns the time
#25 left an open question — "revisit when a coating genuinely needs to occupy
the bay for more than one working day" — and the owner has now answered it from
the other end. The problem was never that a coating is too long for the day; it
is that the shop cannot know in advance how long it will take, because that
depends on paint it has not seen yet. Max already offered exactly one start per
day, so a customer picking "9:00 AM" was picking the only slot there was and
being told a time nobody had agreed to.

Coating packages are therefore booked by DATE. The customer picks a day, the
shop calls to arrange the drop-off, and the date carries no capacity at all.

- **`appointments.time_to_be_confirmed` is the whole mechanism.** A date-only
  booking still stores `starts_at` — that day's opening time — so it sits on
  the right calendar day for every "what is on today" query and every ordering.
  That stored time is scaffolding, never a promise: the row holds no bay and no
  staff member, `loadDayContext` skips it, and `appointment-time.ts` is the one
  place that decides how a time is printed, so every surface says "Time to be
  confirmed" instead. Reminders skip it too — there is nothing to remind anyone
  of. Rescheduling it onto a real slot clears the flag, and it becomes an
  ordinary appointment that holds the bay like any other.
- **No ceiling on coatings per date.** This falls straight out of holding no
  capacity: the shop can take as many coating dates as it is offered and
  sequence them by hand. It also means a coating never blocks a detail from
  being booked that morning, which the old model would have done for a slot the
  coating was not actually using.
- **The catalogue decides, not the form.** `priceBooking` now returns
  `serviceSlugs`, and the booking transaction reads `isDateOnlyBookingSlug` from
  the same rows the price came from. A customer booking a coating is date-only
  whatever `startMs` the request carried, and a customer booking anything else
  still owes a real slot — otherwise omitting the field would have been a way
  past the availability check. Staff keep the choice, because staff ARE the
  phone call that agrees the time.
- **Notice is measured in days, not hours, for a date-only booking.** The
  customer is not claiming a time, so checking "is the opening time 24 hours
  away" would refuse dates the date picker itself offers. The rule is simply
  that the day must still be ahead, must be a day the shop is open, and must
  fall inside the booking window.
- **Ceramic protection is unchanged** — it is a two-hour job that still fits an
  ordinary slot, and blurring the two products is exactly what #25 forbids.

**Revisit when:** a second service needs this. `isDateOnlyBookingSlug` is a
predicate over slugs precisely so it can grow, but if the list stops being "the
coating packages" it belongs in a `services` column the owner can tick in Admin.

## 28. The home page names two products, not four packages
The home page had grown to nine bands, and the top of it was a four-card price
list — three detailing packages plus one coating package — followed by a
separate ceramic protection band. It asked a first-time visitor to compare a
$399 coating with a $150 interior clean before they knew the shop sold two
different kinds of thing.

- **Two cards: our detailing packages, and ceramic coating & protection.** Each
  names the products inside it with a "from" price and links straight to them.
  The standalone ceramic protection band is gone — it existed to surface a
  product that is now named on the front of a card, and removing it is most of
  the length the owner wanted back.
- **`/services` groups the same way**, for the same reason: a "Popular packages"
  section of the three detailing packages, then a short ceramic section holding
  both ceramic products under one heading. Compare packages, the extras and the
  complete menu are untouched.
- **Both surfaces still resolve ceramic through `resolveCeramicMenu`**, so the
  two-product presentation and every price on it stay defined in exactly one
  place (#25), and the `$120` figure still cannot appear without the sentence
  that qualifies it.

**Revisit when:** the shop sells a third kind of thing — paint correction as a
priced package, say. That is a third card, not a longer list inside one of these.

## 29. Two menus, one grouping — and a coating never quotes hours
Three surfaces were listing services as one flat run and letting the catalogue's
own ordering decide what a customer saw first.

- **The Services dropdown is two groups behind one overview link.** "All
  services" stays pinned at the top; below it sit "Detailing" and "Ceramic
  Coating", side by side. The ceramic group names the two PRODUCTS (#25) —
  ceramic coating and ceramic protection — never Crystal, Pro and Max: a
  customer chooses between the products here and picks a package on the coating
  page. The mobile menu renders the same two groups from the same constants.
- **The booking step groups by catalogue category.** `services.sort` orders
  services *within* a category, so ordering by it alone interleaved the
  catalogue — ceramic protection, Ultimate Detail, a coating package, Signature
  Detail — and asked the customer to read all nine cards to find the two they
  came for. `/book` now sorts by category first and the wizard cuts consecutive
  runs into sections, so the grouping has one source of ordering (the server)
  rather than a second list to keep in step. The category moves off each card,
  where it was only repeating its own heading.
- **Ceramic coating quotes no working duration** — not on the packages page, not
  on a package's own page, not in the booking estimate, and not in the SEO FAQ
  that used to name five, seven and seven and a half hours. This follows from
  #27: a coating is booked by date and sequenced by hand, so its hours describe
  the shop's schedule, and printed beside a price they read as a collection time
  nobody promised. `hidesWorkDuration` is the one predicate, sitting beside
  `isDateOnlyBookingSlug` for the same set of slugs and the same reason. The
  duration column is untouched — scheduling and staffing still need it.
- **Ceramic protection still quotes its hours.** It is a two-hour job booked
  into an ordinary slot, and blurring the two products is what #25 forbids.

**Revisit when:** the nav groups stop matching the catalogue's own categories.
The dropdown's two groups are hand-written because they are an editorial
shortlist, not the whole menu; if the owner starts expecting Admin → Services to
move them, they need to come from the category rows like the booking step does.

## 30. Win-back campaigns: the CRM decides who may be messaged, not the sender
Cancellations and no-shows are the shop's most obvious repeat business, so
Admin → Marketing now builds a campaign list from them directly instead of
asking the owner to copy names out of the appointment book.

The audience is **one row per missed appointment**, not per customer, because
the owner is choosing who to chase by looking at what actually happened —
somebody who cancelled twice is a different conversation from somebody who
cancelled once. Queueing collapses them anyway: `outreach_recipients` is unique
on the destination, so a duplicate cannot become a second message.

The decisions that would not be obvious from the code alone:

- **A no-show can now record a reason, and "none" is a real answer.**
  `cancellation_reason` only ever covered cancellations; a no-show's reason
  lived in the audit log, which the campaign screens cannot practically join.
  `appointments.no_show_note` is optional on purpose and the list prints "No
  reason recorded" rather than a blank — for a win-back list, *nobody told us
  anything* is the useful fact, not missing data.
- **CASL footing is computed from the shop's own records, never assumed.**
  `sendMessage` refuses marketing to anyone without recorded consent (#8), so
  queueing these people blind would produce a campaign where every row comes
  back "skipped" — safe, and useless. Instead each row is resolved to a real
  basis: a **paid invoice** inside two years is an existing business
  relationship; otherwise the missed booking itself is an **inquiry**, which
  runs only six months. An issued-but-unpaid invoice is not a purchase and does
  not open the two-year window. Rows with neither are shown greyed out with the
  reason, and the action refuses them rather than consenting them into
  existence. Express consent already on file is never overwritten by a weaker
  implied basis.
- **The selection is re-checked server-side.** The ticked ids come from a list
  the browser rendered minutes ago. An appointment since rebooked, or a customer
  since opted out, must not be queued because a stale checkbox said so.
- **`{{LastVisit}}` is snapshotted onto the recipient**, like the other merge
  values, so editing or reopening the appointment later cannot change what we
  can show the campaign was built from. `context_note` records why they were on
  the list in the same way.

**Revisit when:** the shop wants this to run unattended. The audience query and
the claim/send split already support it; what is missing is a decision about
re-contact cadence, which is a business call rather than a technical one.

## 31. Pasted HTML emails, and the preview that admits what it cannot show
An email campaign may carry a designed HTML template pasted straight from Canva,
Mailchimp or a designer, alongside — never instead of — the plain-text body.

- **Always multipart.** `body` stays the text part. Where the owner has not
  written one it is derived from the same merged HTML, so the two parts can
  never describe different offers, and a client that blocks HTML still gets a
  readable message.
- **The CASL footer is injected, not trusted to the template.** Same rule as
  #20, in markup: the identity block and unsubscribe link are appended inside
  `</body>`, because Gmail discards what follows `</html>`.
- **Dangerous constructs are rejected at save time, not stripped.** Scripts,
  iframes, objects, forms, inline event handlers, `javascript:` links and meta
  refreshes fail the save with the reason. Silently rewriting somebody's
  template and sending the result is worse than refusing it — the owner would
  have approved a preview of something we then changed. `<style>` is kept; real
  email templates need it.
- **The preview is a sandboxed iframe, never `dangerouslySetInnerHTML`**, which
  would hand the admin session to whatever was pasted.
- **The preview does not show hosted images, and says so.** A `srcdoc` frame
  inherits the page's CSP, and the site policy allows images only from `'self'`.
  The fix would be carving an exception out of the security header that protects
  every page, which is not a trade worth making for a convenience: the test send
  already delivers the real template to the owner's own inbox. The panel tells
  the reader that rather than letting them conclude their design is broken.

## 32. The light admin's `text-white` remap needed an opt-out
The admin workspace turns the dark ink scale inside out (`.admin-shell`), and
repaints every `text-white` navy so that roughly two hundred legacy call sites
authored for a dark canvas stay readable. Components that bring their **own**
dark background were caught by the same rule and rendered navy text on a navy
button — a contrast ratio of 1.00:1, which is to say invisible.

The blanket rule stays, because those two hundred call sites still depend on it.
Elements with their own dark surface opt out with `admin-on-dark`, which wins on
specificity. Two matching foreground bugs came from the same inversion:
`text-ink-950` on the gold buttons rendered near-white (1.96:1), and
`text-ink-500`/`600` body copy sat at 3.76:1 and 2.15:1. All three are fixed in
`globals.css` by utility, not by touching call sites, so backgrounds and borders
built on the same scale are unaffected.

**Revisit when:** the legacy dark-canvas components are finally rewritten. At
that point the `text-white` repaint and the three foreground overrides can all
go, and `admin-on-dark` with them.

## 33. The new-customer wash offer: a fixed price, and two caps that can't lose a race
The offer is "your first hand wash, $15.99 — car, SUV, pickup or van, one
price", for new customers only, one per person and one per licence plate. It
lands on its own direct-response page at `/offers/first-wash`, issues a code, and
hands the customer into the ordinary booking wizard with that code applied.

Consequential choices:

- **A promo PRICE, not a percentage.** Against live catalogue prices of $30 for
  a car and $35 for anything larger, the one advertised figure is 46.7% and
  54.3% off. One price across two regular prices is precisely what a rate cannot
  express, and rounding the two together would put a number on the page that the
  booking then contradicts. So `washOffer.priceCentsByCategory` is the anchor
  and the discount is derived as `catalogue − promo` per vehicle category.
  This is why it lives beside `promotion` in settings rather than inside it.
- **One price for every size, still stored per size.** The owners dropped the
  $17.99 larger-vehicle price on 2026-09-12: an SUV genuinely costs more to wash
  and the catalogue still says so, but the point of this offer is a first visit,
  not a margin on it. The map stays per-category because it is the eligibility
  list as much as the price list — an absent category is not covered, which is
  what keeps commercial vehicles, quoted individually, out of a fixed-price
  offer — and because the prices are editable in Admin. The landing page
  therefore READS whether the sizes agree rather than assuming it: if they are
  ever set apart again it quotes the higher figure and drops the "any vehicle"
  claim, so the advertised price is never one a customer could be charged above.
  The saving is stated as a range ($14.01–$19.01), because it is measured
  against two different catalogue prices.
- **The vehicle size is still asked on the claim form**, with no price beside it.
  It decides how long the bay is held and tells the shop what is coming through
  the door, and it is on the claim before anyone books. It is not pricing input:
  the booked vehicle is what the catalogue prices from, so somebody who says
  "car" and arrives in a pickup is charged the pickup's catalogue price with the
  discount absorbing the difference — the offer is honoured, not voided.
- **The wash is still booked at its catalogue price, with the saving as a
  discount.** Writing the line at $15.99 directly would have been simpler and
  wrong: `appointments.discount_cents` would read zero, the invoice would not
  show the saving, and reporting could not tell a promotional wash from a cheap
  one. It also keeps the advertised "regular price" honest — the struck-through
  figures on the landing page are read from the same catalogue rows the booking
  prices from, so it can never advertise a price the shop does not charge.
  Canada's Competition Act measures a savings claim against exactly that.
- **A `offer_claims` table, which is decision 14's "revisit when".** That
  decision said to promote the settings blob to a table the moment an offer
  needed usage caps. Two caps, so: a table. The PRICES stay in
  `business_settings` where staff can change them without a deploy.
- **Both caps are partial unique indexes, not queries.** `(offer_code,
  phone_normalized)` and `(offer_code, email_normalized)` excluding voided rows;
  `(offer_code, redeemed_plate_normalized)` with no status condition at all. Two
  staff checking in two cars at once would both pass a SELECT-then-INSERT check
  and both be wrong. Releasing a claim frees the PERSON to claim again; it never
  frees the car.
- **Re-claiming returns the same code rather than an error.** People lose the
  text — but the real reason is that an identical response either way means the
  form cannot be used to ask "is this number one of your customers?". Decision
  14 refused to build that oracle and this must not quietly reintroduce it. The
  "are you actually a new customer" question is answered where it already was:
  server-side inside the booking transaction, and again at the counter.
- **The code is bound to the phone number it was issued to.** It is not a bearer
  token: `claimBelongsTo` is checked before pricing and the claim is re-read
  under the booking locks. A code posted in a Facebook group buys nobody a wash.
  The booking form arrives pre-filled from the claim, so this costs the real
  claimant nothing.
- **The licence plate is never collected online.** A plate typed by a stranger
  proves nothing and asking for one costs claims. Staff enter it on the
  appointment when the car is in front of them — the first moment it is a fact —
  and a plate that has already had its promotional wash is refused outright.
  Refusal does not reprice anything; staff use "Change packages" (decision 21),
  which is already the one audited place a booking's money moves.
- **Spending the claim is conditional on it still being `issued`**, inside the
  same transaction and under the same bay/staff locks as decision 3. Losing that
  race rolls the whole booking back — no appointment, no customer, no vehicle —
  exactly as losing the first-time re-check does.
- **`isNewCustomer` is stricter than `isFirstTimeDetailCustomer`.** The older one
  asks "have you had one of these packages before", which is right for an offer
  on a package. This offer says *new customer*: somebody who had a $200 detail
  last year is not new, whatever we have or have not washed for them.
- **The landing page is outside the public layout.** A direct-response page has
  one job, and the site header is nine ways to leave it before the form is
  filled in. What is kept is the measurement — attribution and both pixels —
  because a landing page that cannot be attributed is spend nobody can judge.
- **Code delivery is transactional, and best effort.** The code is on the screen
  before any message is attempted: SMS is not carrier-registered yet, and a
  funnel that depends on a text arriving stops working the day the provider
  does. The messages are `confirmation` kind (the customer asked for this), but
  every body still names the sender, gives a phone number and offers a way out,
  because CASL wants all three of any commercial message. The marketing tick-box
  is separate, unticked, and never a condition of the offer.
- **Unsubscribe links now resolve leads as well as campaign recipients.** Same
  signed-token scheme, branched on the id prefix — somebody who gave us their
  address directly has the same right to leave as somebody on a campaign list.

**Revisit when:** a second simultaneous fixed-price offer is wanted → the
settings blob becomes a row in a `campaigns` table and `offer_claims.offer_code`
is already the foreign key it would need.

## 34. Unbundling the detail: seat shampoo becomes the extra, and the packages come down
On 2026-09-16 the owners took seat shampoo out of all three detailing packages
and sold it back as an add-on. Every package price fell by what the shampoo now
costs — $40 off a sedan, $50 off an SUV, truck or van — and Interior Detail was
cut past that to a flat $99 headline.

| slug | sedan | large | was |
| --- | --- | --- | --- |
| `complete-detail-engine` | $160 | $200 | $200 / $250 |
| `the-works` | $135 | $175 | $175 / $225 |
| `interior-detail` | $99 | $125 | $150 / $175 |

Consequential choices:

- **The checklist came out of the packages too, not just the price.** All three
  packages now render one shared `INTERIOR_CHECKLIST`, and the word every list
  lost is "deep-clean". Dropping $40 while still promising a deep clean of the
  seats would have sold the shampoo twice — once inside the package and once as
  the extra — so the copy, the seeded `short_description`s and the nav subtitles
  all now say "detailed clean", and `/services/interior-detail` answers "is seat
  shampoo included?" in as many words. The three lists are one constant because
  they are one promise: Ultimate and Signature add exterior work on top of an
  Interior Detail, they do not do different interior work.
- **The large-vehicle uplift moved, in both directions.** A $49.99 shampoo came
  off a price that was only $39.99 lower for a sedan, so Ultimate's and
  Signature's uplift narrows from $50 to $40. Interior Detail's WIDENS, $25 to
  $26, purely because its sedan price was cut to a round $99 rather than to the
  $110 the rule gives. Both are the ordinary `service_vehicle_adjustments`
  delta; neither is a second pricing rule.
- **Seat shampoo is linked to exactly the three packages it left.** Not to Wash
  & Interior Refresh ($70) or Basic Interior Clean ($50), where a $39.99 extra
  would cost more than half of what it sits under. `priceBooking` refuses an
  add-on that is not linked to a selected service, so this is a server rule, not
  a hidden option. Headlight restoration ($99, no size adjustment — the lenses
  are the same job on any vehicle) is linked to the four packages with exterior
  work, the same set the wax is on.
- **"Wax / Buff" was a name for work the shop does not do.** The buff was never
  performed; only the wax was. The add-on is now "Wax" at $69, down from $120.
  Renaming a row the owners can edit in Admin is normally forbidden (decision
  25's rule that migrations address rows by slug and never write `name`) — the
  exception is that removing "Buff" *is* the correction, and the migration is
  guarded to fire only while the name is still the seeded one.
- **Durations were deliberately left alone.** Interior Detail still holds 90
  minutes of bay time at $99, and the wax still holds two hours at $69. How much
  shop capacity a cheaper package should occupy is a scheduling decision the
  owners make against real jobs, and guessing it here would quietly change what
  the slot engine can offer. The seat shampoo add-on's own 45 minutes (+15 for a
  large vehicle) is a new row and had to be given some value.
- **A migration, not a seed change.** `runSeed` writes the catalogue only when
  `service_categories` is empty, so on an installation that already has one the
  seed is a no-op forever and a deploy alone would have left production on the
  old prices. `drizzle/0025` carries the change; the seed is updated in the same
  commit so a fresh database starts in the same place.

- **The comparison table grew a third state.** `COMPARISON_ROWS` was pairs of
  booleans; seat shampoo is neither included nor unavailable, so "addon" renders
  a badge instead of a tick or a dash. A tick would promise what no package now
  does, and a dash would hide that it can be bought at all.
- **The package cards stopped letting text decide their layout.** The price pill
  shared a flex row with the title, and three-up the card's content box (318px)
  is narrower than the widest title plus the pill — so the pill wrapped under the
  title on Ultimate and Signature and sat in the top corner on Interior, purely
  because "Interior Detail" and "$99.00" are a few pixels shorter. The pill now
  shares the top row with the eyebrow, never shrinks, and the title has a row to
  itself, so the three cards agree at every width regardless of what the names
  and prices happen to measure.

**Revisit when:** a second package gets unbundled the same way → the shared
`INTERIOR_CHECKLIST` needs to become per-package data again, most naturally the
`long_description` column that already exists and is owner-editable.

## 35. First-wash codes at the counter, "completed" leads, and nudges that are not a campaign
Two gaps showed up in the first week of the live wash offer (decision 33). A
customer walked in holding a code they had never booked, so the only place a
plate could be recorded — the appointment — did not exist; staff washed and
invoiced the car by hand and the code stayed live. And most claimants take the
code and do not book, with no tool to follow up with them except a marketing
campaign built for pasted lists.

Consequential choices:

- **Walk-in redemption records the plate, not the price.** Workflow → Redeem
  wash code goes through the same `redeemClaimAgainstPlate` and the same
  partial unique index as the appointment path, so a plate is spent however
  the car arrived. Money is left to the invoice, exactly as decision 33 left it
  to "Change packages" on a booking: one audited place moves money, and this is
  not it. Reception can use the screen (`manage_bookings`); it only records
  facts about a car in front of them.
- **It tells staff whether the claimant is already a customer.** The public
  claim form must never answer that (decision 14); the counter needs it before
  honouring a new-customer offer, and the answer never leaves the admin. The
  matches are suggestions with their history, not a refusal — the most common
  match is the record staff created for this very visit.
- **The customer is created before the plate is checked.** The car is being
  washed either way, and the record is needed for the invoice whichever price
  applies, so a refused plate does not roll it back.
- **An expired code needs an explicit "honour it anyway".** The terms say it
  lapsed; the owner may still choose to accept it, and the audit row says so.
- **Leads gain `completed`**, set automatically when a claim is redeemed on
  either path and selectable by hand. It is the step after `converted`, so a
  lead linked to a customer may move between those two but not back to an
  earlier stage. The reporting funnel counts a completed lead at every stage,
  because a walk-in reaches "completed" without ever being "booked" and the
  funnel must not show more completions than bookings.
- **Nudges are their own screen, not a campaign.** A campaign is a pasted list
  worked through in batches; this list is "whoever holds an unbooked code" and
  changes by the hour, so it is a live view over `offer_claims`. What it keeps
  from campaigns is everything that protects the shop: sent as `marketing`, so
  the consent gate and the do-not-contact list apply centrally; the email footer
  is appended by the sender; the STOP line is required; 9am–8pm only.
- **Only a live, unbooked code can be nudged.** A booked claim already gets the
  appointment reminder, and the short link only works for a bookable code.
- **One nudge per person per channel per 20 hours, claimed by a conditional
  UPDATE** on `last_sms_nudge_at` / `last_email_nudge_at` before the provider
  is called — the same claim-then-send shape as campaign batches, so two staff
  pressing send together text somebody once. A send that does not go out gives
  the stamp back.
- **Manual nudge counters are separate from `reminders_sent`**, which indexes
  the automatic day-3/7/12 schedule; a text sent by hand must not move it.
  Counters increment only on provider acceptance. The per-person history is
  read from `communications` by lead, so code texts, automatic reminders,
  nudges and replies appear together.
- **The wording is two ordinary message templates** (`offer_claim_nudge_sms`,
  `offer_claim_nudge_email`) inserted by the idempotent seed, with the same
  camelCase placeholders as the other offer-claim templates. The composer sends
  what is on screen, so a one-off edit does not change the default.

**Revisit when:** a second fixed-price offer runs → the nudge list should filter
by `offer_code` rather than assume the one configured offer.


## 36. "Change packages" quotes the car in front of you
Three counter complaints, one root: the re-pricing panel was built to be honest
about not knowing, and staff needed it to be useful instead.

- **The prices on the panel are this vehicle's prices.** It used to list
  catalogue base prices with a note saying the real figure would be worked out
  on save, so a large SUV upgraded at the counter read sedan money on screen and
  there was no way to check the bill before committing to it. The page now loads
  `service_vehicle_adjustments` / `addon_vehicle_adjustments` for the booking's
  own category and adds the delta before rendering — the same fix already made
  for the manual invoice builder's grid, for the same reason. The server still
  re-prices from the catalogue inside `reviseAppointmentLines`: it remains the
  only authority, and it now agrees with what staff were shown.
- **A running subtotal is shown, before discount and tax.** Not the total: the
  discount mode and the tax rate are settled by the server (and the payment
  method can still strip the tax, #18), so a "total" here would be a second,
  worse answer. The subtotal is the number staff are actually checking.
- **A custom line's price is typed, not spun.** The field was a controlled
  number input re-derived as `(priceCents / 100).toFixed(2)` every keystroke, so
  the first digit typed inserted ".00" behind the caret and the only workable
  way to enter $250 was the spinner arrows. The draft now holds the raw text and
  converts on submit, matching the invoice builder. A row left entirely blank is
  dropped rather than sent, because the action rejects an empty description with
  a message about packages that explains nothing.
- **A checked-in visit says where its invoice lives.** A `converted` appointment
  has no "Create invoice" button — by #22 the invoice hangs off the job — and
  the screen used to render nothing at all there, which reads as a missing
  feature to anyone who has just changed the packages and is waiting to bill.
  The panel now names the job and links to it, and says the button appears once
  the job reaches ready for pickup or completed. The invoice is still built from
  the appointment's lines, so re-pricing first is still the right order.

- **The bill comes first, and every line on it is removable.** A revision
  replaces the booking with whatever the form says, but the form only ever
  showed the catalogue: ticking the new package did not untick the old one, and
  a line whose service had been renamed or retired was pre-selected with no
  checkbox to untick at all — it was resubmitted with every revision and kept
  reappearing on the invoice. The panel now opens with "What this change will
  bill": packages, add-ons and custom lines in one list, each with Remove, and
  the subtotal under it. A line the catalogue can no longer price is listed from
  what was booked, flagged, and holds the save until it is removed — the action
  would otherwise refuse the whole change with a message about "one or more
  services" that names nothing. This is the only place a line can be taken off:
  the invoice screen has no line editor, by #21 and #22.
- **The staff member's reason never reaches the invoice.** It is required, and it
  belongs in the audit log: "our mistake", "customer haggled" and "comped the
  interior" are notes for the shop, and the owner does not want them on a
  document the customer is handed. `revisionDiscountReason` now records only
  what happened to the offer — re-applied to the revised package, or the
  original amount kept — and the typed reason stays in `audit_log.reason`. The
  field says so on screen.

**Revisit when:** the panel needs to show durations as well as prices — the size
delta moves both, and a longer job is what triggers the bay-overlap warning
staff then have to confirm.


## 37. The wash offer's second arm: book the time first, hand the code over after
Most people who claimed a first-wash code never booked with it. The funnel asked
them to fill a form, gave them a coupon, and then sent them to `/book` — a
different page, a different theme, a five-step wizard and a second set of
questions — to do the thing the shop actually wanted. The coupon was the reward;
the booking was homework.

So the landing page can now take the appointment itself, and the code becomes
part of the confirmation rather than the prize. Both versions ship, and Admin →
Settings switches between them, because which one converts better is a question
about these customers and not one to be settled by argument.

Consequential choices:

- **The two arms differ in exactly two ways.** What the page asks for after the
  details, and whether anything is sent before an appointment exists. The claim
  record, the caps, the price, the terms and the code itself are identical, so
  the arms are comparable on the one number that matters — of the claims made,
  how many are `booked` — and that number is already on the Offer claims screen
  with no new reporting to build.
- **The claim is still created the moment the details are submitted**, in both
  arms, before a time is chosen. Someone who gives their number and then
  abandons the time picker is a lead the shop can work, and the existing nudges
  already know how to chase an unbooked claim. Withholding the *code* is the
  experiment; withholding the *lead* would just be losing it.
- **Nothing is sent until the booking exists.** In the book-first arm the code
  text and email are not sent at claim time — sending them would hand over the
  very thing being withheld, and leave the customer holding a coupon and half a
  booking. When the appointment is made, ONE message carries both facts
  (`offer_claim_booked_sms` / `_email`). The ordinary booking confirmation is
  deliberately not sent alongside it: two messages about one wash, one of them
  silent about the code, is how somebody arrives unsure what they are paying.
- **The booking is built entirely from the claim.** Name, number, email and
  vehicle size were given to get the code; asking again is the friction this
  exists to remove. `bookWashOfferAction` therefore accepts only a code, a date
  and a start time — the browser never names a service, a price or a customer —
  and everything else is read from the claim the code resolves to.
- **Make and model are not asked for, and that is a trade.** The wash is priced
  by size, the plate is recorded at the counter, and two more fields on a form
  built to be finished in a minute cost more than the details are worth here.
  The vehicle row is written with empty make and model, and `vehicleLabel` now
  says "Vehicle details not given" rather than rendering an empty line above the
  pricing size. Staff fill it in from the appointment if they want it.
- **It reuses `priceBooking` and `createAppointment` unchanged.** Not a second
  booking path: the same double-booking lock, the same in-transaction
  first-time-customer re-check, the same conditional spend of the claim. The
  offer page can no more sell a wash twice than the wizard can, and a returning
  customer is refused there with nothing written — the difference is only that
  they are told at the moment of booking instead of two pages later.
- **A missing flow means the old flow.** Settings are one JSON blob per key, so
  the `washOffer` row saved before this field existed comes back without it, and
  so does anything unrecognised typed into it. Both resolve to `code_first` —
  otherwise switching the test on would be a deploy rather than a checkbox, and
  a typo would be an outage.
- **Coming back to the page after booking returns the code, not a refusal.** A
  spent claim used to answer "this code has already been used", which is the
  right answer for somebody who has had their wash and the wrong one for
  somebody who booked an hour ago and came back to find the code. The page now
  reads the appointment back and shows the time and the code again, unless the
  booking has been cancelled or is already in the past.

- **No price is quoted per payment method, anywhere a customer can see.** The
  shop charges no HST on cash and Interac e-transfer and does charge it on card
  and cheque (#18), and the offer page used to publish that as two prices —
  "$15.99 with cash, $18.07 on card". The owner's position, 2026-09-18: that
  treatment is the shop's own arrangement, settled at the counter, not a
  discount being advertised. Every customer-facing surface now states one price
  with tax on top, and the published terms with it — so the terms version moves
  to `2026-09.4` and outstanding codes keep the version they were issued under.
  Nobody is ever charged above the figure shown, which is the property that
  makes dropping the line safe. The portal's invoice screens are untouched:
  they explain why a specific already-settled invoice has no card button, name
  no price and advertise nothing. `dualPriceLabel` in money.ts renders exactly
  the banned pair and is now called from nothing but its own test — delete it
  rather than finding a use for it.

**Revisit when:** the test is settled. The losing arm's page code, its templates
and the setting itself should then go, rather than being left as a switch nobody
remembers the meaning of — and if a second fixed-price offer is ever run at the
same time, the flow belongs on the offer rather than on the one settings blob.

## 38. Replies are conversations, and a conversation belongs to a number

Every reply a customer sent has been recorded since the Twilio webhook shipped,
and there has never been anywhere to read one. A reply appeared on whichever
customer or lead its number matched, so finding it meant already knowing it was
there — and a reply from a number matching neither record showed up nowhere at
all, because nothing identifying was written on the row. `/admin/messages` is
the screen that was missing.

- **The number is on the message now.** `communications.contact_address` and
  its normalized form are written by both sides: the webhook records who texted
  in, `sendMessage` records who we sent to. Historical inbound rows were
  backfilled in `0030` from the raw Twilio delivery still sitting in
  `webhook_events.payload`, which was the only place the sender's number had
  survived. Normalization is byte-identical to `normalizePhone` — a number keyed
  one way on the send and another way on the reply would thread into a
  conversation of its own and look, convincingly, like it had worked.
- **A thread is a number, not a person.** Two known numbers are two
  conversations even when both belong to one customer. The reply box sends to
  ONE number, so merging a work and a home phone would answer whichever of them
  the thread happened to keep. Ids bridge only where an address is missing,
  which is how messages sent before the column existed still find their thread.
- **Threads are seeded from inbound messages only.** A contact who has never
  written to us has nothing here to answer. Everything else is then pulled in
  around the replies, so a reply is read next to the confirmation or nudge that
  provoked it.
- **Replying is `manual`, not marketing, and has no send window.** Answering
  someone who just texted the shop is a conversation they started: it needs no
  marketing consent, and the 9am–8pm rule that binds campaigns does not apply —
  somebody texting at 9pm is waiting for an answer at 9pm. The opt-out list is
  still checked, because a number that replied STOP is blocked by the carrier
  and the attempt would only fail with error 21610.
- **The reply endpoint is not a "text anybody" endpoint.** `sendReplyAction`
  refuses a number with no inbound message, and resolves the customer and lead
  itself rather than trusting ids from the browser. Without that, every user who
  can open a customer record would have an unlogged way to text any number in
  the country from the shop's Twilio number.
- **Everything that arrived before this screen starts unread.** The owner gets
  one backlog to triage, which is the honest state: nobody has read these in an
  inbox, and the complaint that prompted the work was replies going unseen.

## 39. A tip sits outside the subtotal, and outside the tax
A gratuity is not consideration for a taxable supply, so it carries no HST. The
shape that enforces this is where the money is stored, not a rule anyone has to
remember: `invoices.tip_cents` lives OUTSIDE `subtotal_cents` and is added after
tax, so `total = subtotal - discount + tax + tip`. Every tax and P&L query in the
app already builds its base from `subtotal - discount` — `summarizeTax`,
`computeProfitAndLoss`, `summarizeDiscounts`, the HST working paper — so a tip
cannot reach the tax base or net sales from any direction, including a future
caller nobody has written yet.

Three consequences worth stating, because each one is a place the obvious
implementation is wrong:

- **A percentage tip is taken from the discounted, PRE-tax work.** This shop
  strips HST for cash and Interac (#18), so tipping on the tax-inclusive figure
  would make the same 15% worth less on a cash job than a card one — a
  difference no customer would accept and no staff member could explain.
- **Tips can be added after payment**, unlike every other change to a total.
  `setInvoiceTaxExemptAction` refuses to touch an invoice with money against it,
  because re-pricing settled work desynchronises the ledger. A tip is not a
  re-pricing: it is money the customer decided to add once the job was done,
  which is usually as they pay and sometimes after. Adding one reopens a paid
  invoice as `partially_paid`, which is exactly what lets the tip be recorded as
  a payment. The guard that replaces the no-payments rule is narrower and is the
  one that actually matters: a tip may never be lowered below money already
  banked, because `summarizePayments` clamps the balance at zero and the
  overpayment would vanish instead of surfacing as a refund owed.
- **The total is rebuilt from the stored snapshot, never recomputed from the
  line items.** An invoice settled in cash has already had its HST stripped;
  recomputing from lines would silently put that tax back on a document the
  customer has paid. Same reasoning as `resolvePaymentTax`, which subtracts the
  snapshotted tax rather than re-deriving it.

Tips are reported on their own line in the P&L and the tax summary —
deliberately outside net sales, net profit and both tax bases — rather than
folded into either. In the normal case the money passes through the shop to
whoever did the work; if the owner keeps it, it is income, and that is a
question for their accountant, not a default this report should quietly pick.
Showing the figure is what makes cash received reconcile against sales recorded,
which is otherwise an unexplained gap.
**Revisit when:** customers should be able to tip themselves at the pay portal
(the Stripe checkout amount would need to carry it), or tips need attributing to
a specific detailer for payout — payroll is timesheet-based today and a tip
reaches staff as an ordinary payroll expense.

## 40. Staff can book any time; the schedule explains instead of refusing
Reported 2026-09-23: a 210-minute booking (Ultimate Detail on an SUV plus Dog
Hair Clean) showed no slot after 2 p.m. That was the engine working as built,
not a fault: a slot is offered only when setup (15) + work + cleanup (15) ends
by closing, and 240 minutes before an 18:00 close is 14:00. For a customer that
is right — nobody should be promised a finish after the doors shut. For staff it
was wrong, because a car dropped off at closing and collected tomorrow is an
ordinary job the grid had no way to express.

So staff now have **Any time (override)** on the new-appointment screen and on
reschedule: a typed date and time, booked as entered. It deliberately does NOT
enforce opening hours, closing time, closed days, closures, technician shifts,
the slot step or the notice window. It does not skip them silently either.
`assessOverrideWindow` lists every rule the time breaks, including an
already-booked bay, and the first press is refused with those reasons. Only a
second, informed "Book anyway" saves it, and the audit entry records what it
was confirmed over.

- **Double-booking is allowed, not hidden.** When every bay is taken, the
  booking holds no bay and counts as unassigned. The capacity model already
  treats an unassigned appointment as one bay of load (#11), so every booking
  made after it still sees the car.
- **The time is resolved on the server.** The browser sends `HH:MM`; the
  action converts it in the business timezone. No browser clock or offset is
  trusted with the start.
- **Customer paths cannot reach it.** `createAppointmentInTransaction` honours
  `timeOverride` only for a staff actor, the same way it already scopes
  `allowOutsideBookingWindow`. There is a test for it.

The same screen now prices the car in front of it: package and add-on cards
show the vehicle-size price (the "From" price only until a vehicle is chosen),
and the summary is priced by the same `priceBooking` call that saves the
booking, so bundle discounts, HST and deposits match what gets created.
**Revisit when:** customers should be able to request an after-hours drop-off
themselves. That would be a request for staff to confirm, not this override.

## 41. A booking staff take is confirmed to the customer like an online one

Until now the staff booking screen alerted staff and nobody else. A customer
booked over the phone heard nothing until the day-before reminder, and a
booking still waiting on a deposit never got that reminder either. The owner
noticed because customers were asking whether they were booked.

The confirmation now lives in `src/lib/booking/confirmation.ts`, and online
booking and the staff screen both send it from there: the same
`booking_confirmation` email and `booking_confirmation_sms` text, with no price.

- **On by default, with a checkbox to turn it off.** Booking over the phone is
  the common case. Staff untick it for a booking the customer should not hear
  about yet.
- **Nothing for a visit that already happened.** Staff record walk-ins after the
  fact on the same screen, so a booking whose start has passed gets no
  confirmation. A date-only booking counts as upcoming for its whole day.
- **Nothing for a deposit-required booking.** It is not confirmed yet, and staff
  arrange that deposit themselves. Recording the deposit still sends nothing.
  That is the next gap if the owner wants it closed.
- **Read back from the stored appointment.** The staff action does not have the
  customer's contact details, and the stored lines are what was actually saved.
- **Best effort.** The booking is committed first, so a messaging failure never
  turns into a failed booking. This matches the staff alert.

## 42. Quote follow-ups: tracked on the request, sent one at a time, consent from the request

Quote and callback requests had a status and nothing else, so nobody could
tell who had been chased, when, or what they said. A callback request is a
quote request: the ceramic-protection enquiry posts to the same action, and
only `attribution.enquiryType = 'ceramic_callback'` tells the two apart. So
everything below covers both.

- **Two columns on the request, the detail in its own table.**
  `quote_requests.last_followed_up_at` and `next_follow_up_at` exist so the list
  and the dashboard can show and filter without a join.
  `quote_request_activities` holds every follow-up and every staff comment. A
  follow-up is never inferred from `communications`, because that table also
  holds the form's automatic acknowledgement, which is not anyone following up.
- **A follow-up is a sent text, a sent email, or a logged call.** Sending one
  stamps the request, sets the next date (three days out by default, or none),
  and moves a lead that is still `new` to `contacted`. A lead further along is
  left alone. Comments change nothing else.
- **"Due" means the scheduled day has started, on a request that is not
  closed.** The next date is stored as the start of that business-local day.
  New requests are due the day they arrive. The migration made untouched
  (`new`) requests from the last 30 days due. Older ones were left unscheduled
  rather than flooding the dashboard with a backlog nobody will chase.
- **Sent as `follow_up`, not `marketing`.** Almost nobody ticks the marketing
  box on a quote form, so the marketing gate would block nearly every
  follow-up. The request itself is the consent basis: CASL treats an inquiry as
  implied consent for six months. After that, a follow-up needs recorded
  marketing consent, or a phone call. The do-not-contact list always applies.
  Texts must carry the STOP line. Emails get the address and unsubscribe footer
  appended by the sender, with the lead-signed unsubscribe link.
- **Texts only between 9am and 8pm; email any time.** A text buzzes a phone,
  and an email waits in an inbox.
- **One at a time, from the request.** The owner chose this over bulk sends and
  automatic sequences. The wording starts from two editable templates
  (`quote_follow_up_sms`, `quote_follow_up_email`), which the seed creates at
  boot. Editing the default needs `manage_settings`, like the template editor.
  Sending needs `manage_estimates`, like the request page.
- **Leads from the public quote and contact forms now store
  `phone_normalized`.** They never did, so a reply to anything we texted them
  matched no lead. The migration backfilled existing leads with the same SQL as
  0010.

## 43. A mistaken check-in can be undone, until money or the customer is involved

Checking a car in created a job and stamped the appointment `converted`, and
nothing could take that back: a converted appointment has no buttons, and a
job only moves forward. A car checked in by mistake sat on the jobs board for
good. "Undo check-in" on the job screen deletes the job and returns the
appointment to the status it had before, so it can be cancelled, marked a
no-show, or checked in again properly.

- **Only while the job is still "checked in".** Once work has started, "Back
  to checked in" comes first, which keeps the undo a deliberate two steps.
- **Never with an invoice or an extra-work request.** An invoice is a money
  record, and an extra-work request may already have sent the customer an
  approval link. Either one means the visit was real enough to keep.
- **The previous status comes from the check-in audit entry**
  (`before.appointmentStatus`), confirmed or arrived, falling back to
  confirmed.
- **Everything else on the job is cleared, not refused.** The inspection, its
  findings and the QC checklist are deleted. Photos are moved to the vehicle
  rather than deleted, so nothing uploaded is lost and case-study links stay
  valid. The undo entry in the audit log keeps the deleted job and inspection
  rows in `before`.
- **Same permission as check-in** (`work_jobs`), since whoever can make the
  mistake should be able to fix it.

## 44. Helcim replaces Stripe; memberships bill from our own cron

The shop already takes cards on a Helcim terminal, and the owners wanted online
payments, fleet invoice payment, the terminal button and monthly memberships on
the same processor. Stripe had been wired in but never used against the owner's
account, and it was removed rather than kept as a second path.

- **Helcim's API is the only witness.** HelcimPay.js runs Helcim's card form
  over our page, so card numbers never reach us. What the browser reports back
  is a hint: the server re-reads the transaction from Helcim and matches it to
  the checkout before the ledger moves. Each checkout sends Helcim our own
  reference as its invoice number, which is what makes a payment findable
  after a browser closes or a webhook is lost. A hash-verified response, or the
  answer to our own charge call, is accepted even if Helcim does not echo that
  reference. Otherwise a format difference could leave real money unrecorded.
- **One finalizer, three ways in.** The browser's confirmation, the
  `cardTransaction` webhook and the hourly reconciliation all call the same
  locked `finalizeCheckout`. Whichever arrives first records the payment, and
  the rest are no-ops. A payment Helcim reports after its checkout was closed
  is still recorded — money is never turned away. Staff see the result in the
  needs-attention queue as an overpaid invoice.
- **The webhook URL avoids the word "helcim"** (`/api/webhooks/card-payments`),
  because Helcim refuses to save a URL containing it.
- **Every membership month is an invoice with HST.** Memberships, upgrades and
  the Winter Pass are sold through ordinary `sent` invoices, so the invoice
  stays the one tax document and #18's rule applies unchanged. A card keeps
  the tax, and a pass sold for cash at the counter does not.
  `recalculateInvoiceStatus` calls `settlePaidInvoice` when an invoice reaches
  `paid`. That is what issues the pass or starts the month, whichever way the
  money arrived.
- **We charge the saved card ourselves, from the cron tick, instead of using
  Helcim's Recurring API.** The owners' rules need three things:
  - the difference is charged the moment a member upgrades;
  - every member moves to a new plan when the season turns;
  - each charge lands as an invoice we raised first.

  All three are simple when we run the schedule, and unclear in Helcim's
  subscription API. The costs:
  - we retry declined charges ourselves (3/5/7 days, editable);
  - billing depends on the cron, which has failed for weeks before.

  So billing is written to catch up: a month is due whenever the paid one has
  ended. The unique (membership, period start) index makes a month impossible
  to bill twice. Admin shows the last run, and the needs-attention queue flags
  it after three hours of silence.
- **Never retry blind.** Helcim forgets idempotency keys after five minutes. A
  charge whose answer was lost stays open, and before anything charges that
  month again it asks Helcim, by reference, whether it already went through.
  Card refunds follow the same rule.
- **Benefits are spent in the database, not in the UI.**
  `membership_redemptions` is unique per (period, benefit) and pass washes per
  (pass, wash number), among rows that have not been voided. A booking spends
  its benefit inside its own transaction, so two tabs racing for the month's
  wash produce one booking. Cancelling the visit voids the redemption.
- **One car per membership** is the partial unique index on `memberships`.
- **Member discounts compete; they do not stack.** The member allocation is one
  more source in `bestOfAllocations`, per line. Owner's answer, 2026-10-08:
  - Club 15%, Complete 20%;
  - on detailing packages #1–#3, and on add-ons booked with one of them;
  - never on coatings, PPF, tint or dash cams;
  - the best single offer wins.
- **Accounts sign in by a code, and a session belongs to a proved contact.**
  #14 forbids looking anyone up by phone on the public site. Nothing is
  shown until the visitor proves they receive messages at that address, and
  then every customer record carrying it is theirs (the CRM has duplicates).
- **The public booking wizard stays anonymous.** Member washes and member
  pricing are booked from `/account`, where the shop knows who is asking, or
  applied at the counter by staff with the car in front of them.
- **Fleet invoice emails link the workspace, and do not revoke older links.**
  Last month's email must keep working when this month's goes out. "Issue &
  send portal link" on the customer page still revokes every earlier link, and
  is how staff shut one off.

**Not decided here:** whether a Winter Pass is refundable. Terms say only that
it is prepaid and that unused washes expire with the season.
**Revisit when:** Helcim's subscription API demonstrably supports changing a
subscription's plan and amount — then billing could move to it, with the cron
kept as the reconciler.

## 45. Google rating and review count are moved by migration; the nav carries Sign in

The homepage rating, count and review cards are not fetched from Google. The
rating and count live in `business_settings`, and the excerpts in
`src/lib/public-content.ts`. There is no Places API key, and none is exposed to
the browser.

- **Changing the code default is not enough.** Defaults apply only to a key that
  was never saved, and Admin -> Settings writes every field on save. Migration
  0035 raises the stored count to 91 and sets the rating to 4.7 with it. It only
  raises, so a hand-entered number at or past 91 is left alone.
- **Excerpts are quoted word for word** from the five newest listing reviews and
  shortened only at sentence breaks. Names are a first name and an initial. The
  listing page showed a star rating for one of the five, so the rest are
  recorded as 5 on the strength of the text, not the page.
- **The numbers go stale again.** Refresh them in Admin -> Settings, or by
  another migration for the excerpts.
- **Sign in sits in the header**, beside Book Now from the `sm` width up, and in
  the mobile menu below that. It reads "My account" for a signed-in member. It
  links to `/account`, which is the sign-in page when there is no session.

## 46. A fleet's cheque pays many invoices at once, one payment row per invoice

Fleets settle a month of bills with one cheque or transfer. The fleet account
page now has "Record a payment for several invoices": tick the unpaid invoices
(sent, part-paid, overdue), choose the method, optionally enter the cheque
number, and each one is paid in full.

- **One payment row per invoice, not one row split across them.** Receipts,
  refunds, the tax report and the invoice's own status are all per invoice, and
  `recordPaymentAction`'s rules (the tax decided by the first payment — see #18)
  run unchanged on each through the shared `applyManualPayment`. Cash or
  e-transfer therefore strips HST from every invoice it pays; the panel shows how
  much tax comes off before anything is saved.
- **All or nothing.** If any invoice cannot take the method (part-paid the other
  way, paid meanwhile, another customer's), nothing is written and the error
  names the invoice. A half-applied cheque would leave staff reconciling by hand,
  which is the job this replaces.
- **The cheque number lives in `payments.provider_ref`.** That column was
  card-only until now; the invoice page shows it only for hand-recorded methods.
  No migration, so the release is safe on the shared staging/production DB.
- **Receipts are off by default.** Ten receipt emails for one cheque is noise;
  the box is there when the fleet wants them.
- No partial amounts: a cheque that does not cover every ticked invoice in full
  is still recorded one invoice at a time.

## 47. Vehicles can be edited in place, and an edit never re-prices anything

Every vehicle card, on a customer's page and a fleet's page alike, has **Edit**:
year, make, model, trim, size category, colour, plate and condition notes.

- **A new size category changes future prices only.** Booked services,
  invoices, memberships and Winter Passes all stored their price when they were
  made, so nothing already agreed moves. The form says so beside the button.
- **Labels are read live, so a corrected name shows on past records too** —
  the invoice page, PDF and portal. That is the intent (a typo is fixed
  everywhere); the money on those records is untouched. Consolidated fleet
  invoice lines are the exception: their descriptions were written as text when
  the invoice was built and keep the old label.
- **Moving a vehicle to another customer is not part of this.** Edit changes
  the car's details, never whose car it is.
- The audit entry `customer.vehicle_updated` records only the fields that
  changed, before and after. No migration.

## 48. Invoices fall due 30 days after they are sent

`INVOICE_DUE_DAYS` in `src/lib/invoices.ts` (was a literal 14 in
`sendInvoiceAction`). The date is set the first time an invoice is sent and a
re-send does not move it.

- **Invoices already sent keep their date.** Only invoices sent from now on get
  30 days; changing existing due dates would need a data migration and the owner
  did not ask for one. An invoice that is already overdue stays overdue.
- **Fleet statements:** the fleet payment panel (#46) lists oldest-due first,
  so a mixed account shows the 14-day invoices ahead of the 30-day ones.
- No migration.

## 49. Tips are on the dashboard and reports; every customer reply is also emailed to a copy address

**Tips.** Tips were already stored (#39) and in the CSV exports, but no screen
showed them, so the owners could not see what they had been given. They now
appear as a **Tips** tile on the dashboard's month strip, in the Business
overview P&L strip for the chosen month/quarter/year, and in the rolling-window
Tax section — each with the number of invoices that carried one.

- **Still outside net sales, HST and net profit.** The tile is a separate line,
  not a component of any other figure; the tests assert a tip moves none of them.
- **Counted when the invoice is issued, like every P&L and tax figure.** A tip
  added later to an invoice from a past month therefore changes that month's
  total, and a tip on an unpaid (sent) invoice is counted although the money has
  not arrived. The label says "Tips", not "received", for that reason.

**Reply copies.** `replyCopyEmails` is a new business setting (default
`visheshvaibhav10@gmail.com`) that gets an **email** copy of every customer-reply
alert, on top of the Staff alerts lists.

- **A setting, not a hard-coded address**, because a customer's name, number and
  message go to it. It sits under Settings -> Staff alerts where the owners can
  see and remove it. The default lives in code and is merged at read time, so it
  is live on deploy with no migration and no one having to save Settings.
- **Replies only.** Booking alerts keep using the staff lists alone.
- **It counts as a recipient.** With no staff phone or email listed, the copy
  still gets the alert. The existing throttle (one alert per contact per ten
  minutes), the opt-out suppression and the "staff texting the shop number"
  suppression apply to it unchanged, and `notifyOnCustomerReply` switches it off
  with everything else. An address in both lists is emailed once.
- No migration.

## 50. The release audit gate accepts two named advisories, and nothing else

On 2026-10-28 the stage job's `npm audit --omit=dev --audit-level=high` began
failing on two advisories with no compatible fix, blocking every release
including ones that touched no dependency. The owner chose to accept those two
rather than hold the release for the upgrades.

- **`scripts/audit-gate.mjs` replaces the bare audit command** in `ci.yml` and
  `azure-release.yml`. The level is unchanged: any other high or critical
  advisory still fails, and so does an audit that cannot be run or read.
- **Accepted: `GHSA-mrhx-c7xc-m3w5` (zod <4.6.6)** — memory exhaustion on
  oversized constrained collections. The only fix is zod 4, a major upgrade
  across ~31 files. **Exit:** upgrade zod, then delete the entry.
- **Accepted: `GHSA-xcx6-jx8p-x3h5` (@azure/msal-node <=7.0.2, via
  @azure/identity)** — authorization-code-flow parameter disclosure. The app
  uses `DefaultAzureCredential` only for managed-identity storage
  (`src/lib/storage.ts`), never that flow. **Exit:** delete the entry once
  `@azure/identity` moves to a fixed msal-node.
- The script prints each accepted advisory on every run, and says when an entry
  stops matching so it gets removed rather than left to rot.

## 51. Reports cover any date range, not just the last 7/30/90 days

The "Recent performance" half of the Reports screen (revenue, tax and payments,
leads, capacity, and the three CSV exports) only offered rolling 7, 30 and 90
day windows, so the owners could not look at anything older than three months.

- **Any two dates.** A From/To picker sits beside the presets. Both days are
  included in full, in business-local time, the same as a preset. Reversed
  dates are swapped. Anything earlier than 2000 or unreadable falls back to the
  30-day default instead of erroring — the same span the books accept.
- **Presets stay and gain "1 year"** (365 days).
- **The range travels.** The URL carries `from`/`to` (or `range` for a preset),
  the P&L period navigation keeps it, and the exports use the same window.
  Their filenames say `<from>_to_<to>` and the summary CSV header names the
  dates.
- The calendar P&L above was never limited and is unchanged. No migration.

## 52. The invoices export shows Paid and Balance

The Invoices + tax CSV had only a Total column, so a part-paid invoice looked
as if its whole total were still owed.

- **Two columns at the end: Paid and Balance.** Both use `summarizePayments`,
  the same rule as the invoice page and PDF: succeeded payments and deposits,
  less refunds, plus any deposit applied. A cancelled invoice owes 0.
- **As of the export, not the window.** Every payment against the invoice
  counts, even one outside the picked dates, because the question is what is
  owed now. The existing columns are unchanged, so the HST figures are too.
- No migration.

## 53. Cash or e-transfer can keep HST on when the customer pays it

A cash customer wanted HST on their invoice, and paid it, so their employer
would reimburse them. Recording cash always stripped the tax and refused the
taxed amount, so there was no honest way to record it.

- **A checkbox on the manual payment form:** "Customer is paying HST — keep it
  on the invoice". Shown only for cash or e-transfer while the tax is still
  open (first payment). Ticked, the payment is taken against the taxed total
  and the invoice is stamped `tax_treatment = 'added'` with the cash method.
- **It counts as HST collected.** The receipt shows HST under the shop's
  registration number, so that HST must be remitted. `'added'` keeps it in
  the tax report and out of the §18 restatement query.
- **No "No HST charged" line.** That line follows `tax_exempt`, which stays
  false. The admin page says HST was kept on at the customer's request.
- **Any method may finish the balance afterwards** (`paymentMethodConflict`);
  the fleet panel mirrors that.
- **Not built, on purpose:** an invoice showing HST the customer did not pay.
  That is a receipt for tax never collected, used to claim money from a third
  party. It was asked for and declined.
- No migration.

## 54. Net sales counts drafts; HST does not; reports show paid and unpaid

The owners read Net sales as the work the shop has done, but a finished job
added nothing until someone pressed Send, so the dashboard looked low. Reports
also had no plain view of which invoices were paid.

- **Net sales is every invoice raised in the period, drafts included.** Only a
  cancelled invoice is left out. `invoiceCount`, discounts and tips in the P&L
  follow the same set, and so do net profit and margin, so the dashboard tiles
  still add up. Each sales tile says how much of the figure is draft.
- **HST is unchanged and stays on issued invoices.** The P&L and the tax report
  used to cover the same invoices. Now the sales lines can be higher than the
  tax base by exactly the draft amount, which the P&L export shows on its own
  line. `taxCollectedCents`, `grossSalesCents`, HST to remit,
  `summarizeTax` and `summarizeDiscounts` all still ignore drafts. Tax on a draft
  is provisional, because cash or e-transfer strips it at payment (#18).
- **Past months change on deploy.** Any draft dated in a past month now counts
  in that month's sales and profit, and in year-over-year comparisons. Filed HST
  figures do not move. A draft that will never be billed should be cancelled.
- **Reports has a Paid & unpaid section** on the calendar period, with every
  invoice behind the sales figure, what is owed first. Its totals are full
  invoice totals with tax and tips, because that is what a customer owes, so
  Invoiced is higher than Net sales. Paid + unpaid + refunded equals invoiced.
- **The invoices export gains a Payment column**, last so nothing moves. A
  refunded invoice now shows a Balance of 0 rather than its full total, so the
  column sums to the Unpaid figure.
- **Cash-basis Revenue on Reports is unchanged.** It is money received.
- No migration.

## 55. A dash cam landing page, and the Leads screen works as a call queue

The owner is advertising dash cam installation and wanted the resulting
requests to be easy to find and call.

- **`/dash-cams` is a paid-traffic landing page** in the `(landing)` group, so
  it has no site navigation and carries the Google and Meta tags. It is noindex
  and not in the sitemap, like the festive page. The form asks for vehicle type,
  name and phone, plus an optional email, and posts through the public
  `submitQuoteAction`. Requests are ordinary quote requests tagged
  `attribution.enquiryType = "dash_cam"`.
- **Only the dash cam facts the owner already publishes on /winter are on the
  page:** from $99, installation included, professionally installed, helps
  record drives. No models or features are named because none were supplied.
  The price and the three points live in `src/lib/dash-cam-offer.ts`, which the
  Dash Cams card on /winter now also reads, so the two cannot disagree.
- **A "while you're here" section** reads the Ultimate, Signature and Interior
  Detail prices from the catalogue by slug, plus the Winter Pass from
  Memberships settings.
- **A topic is worked out, never stored** (`src/lib/lead-topics.ts`): from the
  lead's `kind` and the `enquiryType` the form stamped. Ceramic callback, Dash
  cam, Festive coating, First wash, General quote, Fleet, Contact. Old rows get
  one too, and there is no migration.
- **"Called" means a follow-up has been logged**, the same thing that moves a
  lead from new to contacted. There is no separate "seen" marker. Opening a
  request does not count.
- **Leads → Quote requests** shows a topic badge, filter chips with live counts
  (Needs a call, Follow-up due, Contacted, Closed) and a topic filter. Each
  count is what you get on clicking it. Order is uncalled first, longest-waiting
  on top, then due follow-ups, then the rest, closed last. The phone number on
  every row is a `tel:` link, kept outside the card's own link.
- **Follow-up wording follows the topic.** With no service attached, a dash cam
  request is "dash cam installation", not "ceramic protection". Ceramic
  callbacks keep "ceramic protection".
- No migration.

## 56. One Leads list with one status; the quote request is the call log

2026-11-22. Staff could not tell what "All leads" and "Quote & callback
requests" were each for: the same people appeared in both, with two different
sets of statuses (new / contacted / qualified / completed / lost against new /
reviewing / estimated / closed) that never agreed.

- **The lead's status is the only status.** `/admin/leads` is a single list of
  leads, newest first, with chips by status (New — not called, Follow-up due,
  Contacted, Qualified, Converted, Completed, Lost) and by topic. The status
  dropdown on each row, on the lead's page and on the call log is the same
  control writing the same column.
- **`quote_requests.status` is now a mirror**, rewritten by
  `mirrorLeadStatusOnRequests` whenever the lead moves (status change,
  conversion, a logged follow-up): new → new; contacted / qualified / converted
  → reviewing, or estimated once it has an estimate; completed / lost → closed.
  The quote status dropdown and its action are gone. Rows left out of step by
  the old separate status are not backfilled; they come back in line the next
  time the lead's status changes or a follow-up is logged.
- **The quote request page is the lead's call log**: log a call, send a
  follow-up, see what happened last. It links back to Leads and to the lead's
  details. Newest-first replaced the "longest waiting first" order from #55,
  which put 60-day-old requests at the top.
- **"Follow-up due"** counts only leads already contacted and not finished
  with. A new lead is waiting for its first call, which the New chip shows.
- **Dashboard**: the due follow-ups card and the separate "New quote requests"
  tile are gone (both live on Leads). "Vehicles in shop" opens Jobs.
- **New appointment** has "Customer not in the list? Add them now" (the same
  round trip as invoices) and an "+ Add vehicle" dialog.
- No migration.

## 57. A discount can be changed on an unpaid invoice

2026-11-28. A ceramic coating booking was checked in and invoiced, and then a
discount was agreed. An invoice raised from a booking only carries the discount
locked at booking, and there was no way to change it. Cancelling and typing a
manual invoice drops the job link and the deposit.

- **Invoice page → Discount**: dollars or percent, optional reason, or remove.
  It replaces the current discount; it does not add to it.
- **Allowed while no payment is recorded on the invoice.** A booking deposit
  does not block it (the tax-treatment control does count a deposit as paid).
- HST is recomputed from the stored subtotal and the invoice's own rate. A
  percentage tip is recomputed; a typed tip is left alone.
- The deposit is re-applied up to the new total; any excess shows as owed back.
- An open online card session for the old total is closed first. A terminal or
  other card payment in progress refuses the change.
- A sent invoice is not re-sent automatically.
- The booking itself is not changed. Cancelling the invoice and re-invoicing,
  or revising the appointment while the invoice is a draft, goes back to the
  booking's discount.
- No migration.


## 58. A fleet account can save extra invoice emails

2026-12-08. Fleet invoices had to reach a second person, and the only way was to
type a CC on every send.

- **Fleet account (or business customer) profile → Also email invoices to**: up
  to 10 addresses, also on the new fleet account form.
- Every invoice send and every payment receipt copies them (as CC) beside the
  main email. If the account has no main email, the first saved one is the "to".
- **They are read at send time and never copied onto the invoice.** Removing an
  address stops it on the next send or receipt, including for older invoices.
  `invoices.cc_emails` still holds only what was typed for that one invoice.
- Everyone listed gets the same fleet workspace link as the contact: all the
  account's invoices, with the ability to pay.
- "Issue & send portal link" still goes to the main contact only, because it is
  how a link that reached the wrong person is shut off.
- Email only. If the invoice template is switched to SMS, nobody is copied.
- Migration 0036, one defaulted column.


## 59. Fleet invoices can be downloaded together

2026-12-10. The fleet account's tick list could only mark invoices paid.

- **Download all** beside "Mark paid" saves the ticked invoices as one ZIP, one
  PDF each, the same PDF the single-invoice download gives.
- It uses the same ticks, so it lists unpaid invoices only. Download before
  marking them paid, as paid invoices leave the list.
- Same permission as the single PDF (`record_payments`). Up to 200 at a time,
  and an unknown id fails the whole download so a ZIP is never short a bill.
- The ZIP writer is ours (`src/lib/zip.ts`, stored entries), so no new
  dependency. No migration.


## 60. Gift cards: sold online, spent like a card

2026-12-11. The shop can take online payments, so customers can now buy digital
gift cards at `/gift-cards` and check a balance at `/gift-cards/balance`.

- **A gift card is not an invoice and not a sale.** Selling one creates a
  `gift_cards` row (a liability) paid through a Helcim checkout of kind
  `gift_card`. Net sales, HST and cash-received totals in Reports leave it out;
  Reports has its own Gift cards section (sold, spent, outstanding).
- **No tax at sale, HST when spent.** A $100 card costs $100 and the page,
  receipt and email say "$100 gift card" with no tax wording (owner, 2026-12-11).
  Spending it is a `payments` row with provider `gift_card`, and
  `PAYMENT_METHOD_TAXABLE.gift_card` is true, so the invoice keeps HST like a
  card payment. An invoice already settled tax-free by cash or e-transfer
  refuses a gift card (the #18 first-payment rule).
- **Digital only.** Presets $50/$100/$150/$250, any whole-dollar amount
  $25–$1,000, and at most $2,000 bought per email in 24 hours. Delivery is now
  or 8am on a chosen date, sent by the hourly cron; up to 5 attempts.
- **Never expires, no fees** (Ontario CPA). Any service; not membership charges
  (a membership invoice refuses it). Booking deposits cannot be paid by gift
  card: it goes on the final invoice.
- **No cash refunds.** A refund of an invoice paid by gift card can go back onto
  that card ("Back onto the gift card"); the card itself is never refunded.
- **Codes are stored in plain text**, 16 characters, shown as XXXX-XXXX-XXXX-XXXX.
  Every email body is already kept in `communications`, so hashing would not
  protect it, and plain codes let staff resend. Viewing a code in Admin is
  audited (`gift_card.code_viewed`).
- The balance lives on the card, changed only under a row lock, with a signed
  `gift_card_entries` ledger (issue, redeem, refund, adjust, void) beside it.
- Customers can spend a card on the invoice payment page; staff apply one from
  the invoice. Lookup and apply need `record_payments`; adjust, void and the
  settings (Admin → Gift cards → Settings, including closing sales) need
  `manage_gift_cards` (owner, manager).
- Migration 0038, additive: two new tables and `payments.gift_card_id`.


## 61. Winter gift code, and a coupon box on the booking page

2026-12-25. A holiday email gives existing contacts 20% off a Crystal or Pro
coating with the code `WINTERGIFT20`, booked by 2027-01-31.

- **20% off the price the site shows now** (owner): Pro is already $100 off, and
  the 20% comes off that sale price. Max and ceramic protection are not covered.
- **Defined in `src/lib/promotions.ts`, not in settings.** The one settings slot
  is running the first-detail ad offer. The code ends itself after January 31.
- **Not shown to anyone without it.** Only the settings offer is sent to every
  visitor; a typed or linked code is looked up on the server.
- **The booking page now has a coupon box.** Links with `?offer=CODE` still
  apply it for the customer.
- **A booking keeps the offer it was made under.** Staff revisions check the code
  against the date the booking was made, not today, for every offer.
- It is one line, one saving: a 50% detailing bundle still applies to the
  detailing line beside a discounted coating.
- The $199 festive Crystal page is gone, as it undercut this. Its address
  redirects to `/offers/ceramic-coating`. Old requests keep their lead topic.
- No migration.
- **Campaign imports** gained a fourth consent reason, "Booked or asked for a
  quote in the last 6 months", refused for anything older, and an optional
  `date` column so each contact carries their own date. An import no longer
  overwrites consent already on file. The email footer now says why in words
  true of everyone on the list.
