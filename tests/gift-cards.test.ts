import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";

/**
 * Gift cards end to end against the test database: buying one through a
 * (stand-in) Helcim checkout, delivery now and on a chosen day, spending it on
 * invoices, refunds back onto it, and the reports leaving it out of cash
 * received. Helcim is replaced by an in-memory ledger reached only through the
 * client functions production uses.
 */
const helcim = vi.hoisted(() => {
  const transactions = new Map<string, Record<string, unknown>>();
  let nextId = 700000;
  return {
    transactions,
    add(fields: Record<string, unknown>) {
      const id = String(++nextId);
      const tx = { transactionId: id, status: "APPROVED", type: "purchase", currency: "CAD", cardNumber: "4124939999", cardType: "VI", ...fields };
      transactions.set(id, tx);
      return tx;
    },
    initialize: vi.fn(async () => ({ checkoutToken: "checkout_token", secretToken: "secret_token" })),
  };
});

vi.mock("@/lib/helcim/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/helcim/client")>();
  return {
    ...actual,
    initializeCheckout: helcim.initialize,
    getCardTransaction: async (id: string) => {
      const tx = helcim.transactions.get(id);
      return tx ? actual.normalizeTransaction(tx) : null;
    },
    findCardTransactionsByInvoiceNumber: async (invoiceNumber: string) =>
      [...helcim.transactions.values()].filter((t) => t.invoiceNumber === invoiceNumber).map(actual.normalizeTransaction),
  };
});
vi.mock("@/lib/rate-limit", () => ({
  consumeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 9, retryAfterSeconds: 0 })),
}));

import { db, getPool, schema } from "../src/db";
import { newId } from "../src/lib/id";
import { formatGiftCardCode, generateGiftCardCode, normalizeGiftCardCode } from "../src/lib/gift-cards/codes";
import { GIFT_CARD_SETTINGS_DEFAULTS } from "../src/lib/gift-cards/config";
import {
  adjustGiftCard,
  lookupGiftCard,
  redeemGiftCard,
  refundInvoiceToGiftCard,
  voidGiftCard,
} from "../src/lib/gift-cards/ledger";
import { buildGiftCardEmail, deliverDueGiftCards } from "../src/lib/gift-cards/notify";
import { beginGiftCardPurchase, validateGiftCardPurchase, type GiftCardPurchaseInput } from "../src/lib/gift-cards/purchase";
import { giftCardTotals } from "../src/lib/gift-cards/totals";
import { beginInvoicesCheckout, getRefundAvailability, handleCardTransactionEvent } from "../src/lib/payments";
import { summarizePaymentMethods, summarizeRevenue } from "../src/lib/reporting";
import { getSettings, SETTINGS_DEFAULTS } from "../src/lib/settings";
import { zonedToUtc } from "../src/lib/tz";

const TZ = SETTINGS_DEFAULTS.timezone;

async function resetDb() {
  await db().execute(sql`
    TRUNCATE gift_card_entries, gift_cards, payment_checkouts, payments, webhook_events, access_tokens, invoice_line_items,
             invoices, membership_periods, memberships, membership_plans, appointment_services, appointments, vehicles,
             customers, communications, message_templates, business_settings, audit_log, rate_limit_buckets, staff_users CASCADE
  `);
  helcim.transactions.clear();
}

beforeEach(resetDb);
afterAll(async () => {
  await getPool().end();
});

function purchase(overrides: Partial<GiftCardPurchaseInput> = {}): GiftCardPurchaseInput {
  return {
    amountCents: 10_000,
    purchaser: { firstName: "Gift", lastName: "Giver", email: "giver@example.com", phone: "905-555-0100" },
    recipient: { name: "Lucky Friend", email: "friend@example.com" },
    message: "Merry Christmas <3",
    termsAccepted: true,
    ...overrides,
  };
}

/** Buys a card and pays for it through the webhook path. Returns the active card. */
async function buyCard(overrides: Partial<GiftCardPurchaseInput> = {}) {
  const started = await beginGiftCardPurchase(purchase(overrides));
  if (!started.ok) throw new Error(started.error);
  const [checkout] = await db().select().from(schema.paymentCheckouts).where(eq(schema.paymentCheckouts.id, started.checkoutId));
  const tx = helcim.add({ amount: (started.amountCents / 100).toFixed(2), invoiceNumber: checkout.reference });
  await handleCardTransactionEvent(String(tx.transactionId));
  return card(started.giftCardId);
}

async function card(id: string) {
  return (await db().select().from(schema.giftCards).where(eq(schema.giftCards.id, id)))[0];
}

async function customer() {
  const id = newId("cus");
  await db().insert(schema.customers).values({ id, firstName: "Holder", lastName: "Customer", email: `${id}@example.com` });
  return id;
}

let invoiceNumber = 9100;
async function invoice(customerId: string, overrides: Partial<typeof schema.invoices.$inferInsert> = {}) {
  const id = newId("inv");
  await db().insert(schema.invoices).values({
    id,
    number: ++invoiceNumber,
    customerId,
    status: "sent",
    subtotalCents: 10_000,
    taxRateBp: 1300,
    taxCents: 1_300,
    totalCents: 11_300,
    ...overrides,
  });
  return id;
}

async function invoiceRow(id: string) {
  return (await db().select().from(schema.invoices).where(eq(schema.invoices.id, id)))[0];
}

const base = { taxLabel: "HST", currency: "CAD" };
const staffActor = async () => {
  const id = newId("usr");
  await db().insert(schema.staffUsers).values({ id, name: "Front Desk", email: `${id}@example.com`, passwordHash: "x", role: "manager" });
  return { type: "staff" as const, id };
};

describe("gift card codes", () => {
  it("generates 16 unambiguous characters and reads them back however they are typed", () => {
    const code = generateGiftCardCode();
    expect(code).toMatch(/^[2-9A-HJKMNP-Z]{16}$/);
    expect(normalizeGiftCardCode(formatGiftCardCode(code).toLowerCase())).toBe(code);
    expect(normalizeGiftCardCode(` ${code.slice(0, 8)} ${code.slice(8)} `)).toBe(code);
    expect(normalizeGiftCardCode("O0I1-ABCD-EFGH-JKMN")).toBeNull();
    expect(normalizeGiftCardCode("SHORT")).toBeNull();
    expect(normalizeGiftCardCode(42)).toBeNull();
  });
});

describe("buying a gift card", () => {
  const config = { ...GIFT_CARD_SETTINGS_DEFAULTS };
  const now = new Date("2026-12-12T15:00:00Z");

  it("holds the owners' limits: whole dollars, $25 to $1,000, terms accepted", () => {
    expect(validateGiftCardPurchase(purchase({ amountCents: 2_000 }), config, TZ, now)).toMatchObject({ ok: false });
    expect(validateGiftCardPurchase(purchase({ amountCents: 100_100 }), config, TZ, now)).toMatchObject({ ok: false });
    expect(validateGiftCardPurchase(purchase({ amountCents: 5_050 }), config, TZ, now)).toMatchObject({ ok: false });
    expect(validateGiftCardPurchase(purchase({ termsAccepted: false }), config, TZ, now)).toMatchObject({ ok: false });
    expect(validateGiftCardPurchase(purchase({ amountCents: 2_500 }), config, TZ, now)).toMatchObject({ ok: true });
    expect(validateGiftCardPurchase(purchase({ amountCents: 100_000 }), config, TZ, now)).toMatchObject({ ok: true });
    expect(validateGiftCardPurchase(purchase(), { ...config, salesOpen: false }, TZ, now)).toMatchObject({ ok: false });
  });

  it("sends today's cards at once and a chosen day's at 8am shop time; never in the past", () => {
    const today = validateGiftCardPurchase(purchase({ deliverOn: null }), config, TZ, now);
    expect(today).toEqual({ ok: true, deliverAt: now });
    const christmas = validateGiftCardPurchase(purchase({ deliverOn: "2026-12-25" }), config, TZ, now);
    expect(christmas).toEqual({ ok: true, deliverAt: zonedToUtc(TZ, 2026, 12, 25, 8, 0) });
    expect(validateGiftCardPurchase(purchase({ deliverOn: "2026-12-01" }), config, TZ, now)).toMatchObject({ ok: false });
    expect(validateGiftCardPurchase(purchase({ deliverOn: "2028-01-01" }), config, TZ, now)).toMatchObject({ ok: false });
  });

  it("charges exactly the card's value with no tax and no invoice, and holds no money until Helcim confirms", async () => {
    const started = await beginGiftCardPurchase(purchase({ amountCents: 15_000 }));
    if (!started.ok) throw new Error(started.error);
    expect(started.amountCents).toBe(15_000);
    const pending = await card(started.giftCardId);
    expect(pending).toMatchObject({ status: "pending_payment", balanceCents: 0, initialCents: 15_000 });
    const rows = await db().select().from(schema.payments).where(eq(schema.payments.checkoutId, started.checkoutId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ invoiceId: null, giftCardId: started.giftCardId, amountCents: 15_000, status: "pending" });
    expect(await db().select().from(schema.invoices)).toHaveLength(0);
    expect(await lookupGiftCard(pending.code)).toMatchObject({ ok: false });
  });

  it("activates the card when paid, then sends the buyer a receipt and the recipient the card", async () => {
    const active = await buyCard();
    expect(active).toMatchObject({ status: "active", balanceCents: 10_000 });
    expect(active.deliveredAt).not.toBeNull();
    const entries = await db().select().from(schema.giftCardEntries).where(eq(schema.giftCardEntries.giftCardId, active.id));
    expect(entries.map((e) => [e.kind, e.amountCents])).toEqual([["issue", 10_000]]);

    const mail = await db().select().from(schema.communications).where(eq(schema.communications.kind, "gift_card"));
    const toFriend = mail.find((m) => m.contactAddress === "friend@example.com");
    const toGiver = mail.find((m) => m.contactAddress === "giver@example.com");
    expect(toFriend?.body).toContain(formatGiftCardCode(active.code));
    expect(toFriend?.subject).toContain("Gift sent you a $100 gift card");
    expect(toGiver?.body).not.toContain(formatGiftCardCode(active.code));
    expect(toGiver?.body).toContain("We've emailed it to Lucky Friend");

    // A second confirmation of the same payment changes nothing.
    const [checkout] = await db().select().from(schema.paymentCheckouts).where(eq(schema.paymentCheckouts.id, active.checkoutId!));
    await handleCardTransactionEvent(checkout.helcimTransactionId!);
    expect((await card(active.id)).balanceCents).toBe(10_000);
    expect(await db().select().from(schema.giftCardEntries)).toHaveLength(1);
  });

  it("escapes what the buyer typed and never mentions tax in the card email", async () => {
    const active = await buyCard({ message: "<script>alert(1)</script>", recipient: { name: "A & B", email: "ab@example.com" } });
    const email = buildGiftCardEmail(active, await getSettings(), "https://example.com");
    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("&lt;script&gt;");
    expect(email.html).toContain("A &amp; B");
    expect(`${email.text} ${email.html}`).not.toMatch(/HST|tax/i);
  });

  it("holds a card for a chosen day and sends it once, from the hourly tick", async () => {
    const tomorrow = new Date(Date.now() + 2 * 86_400_000);
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(tomorrow);
    const active = await buyCard({ deliverOn: day });
    expect(active.deliveredAt).toBeNull();
    const sentToFriend = async () =>
      (await db().select().from(schema.communications).where(and(eq(schema.communications.kind, "gift_card"), eq(schema.communications.contactAddress, "friend@example.com")))).length;
    expect(await sentToFriend()).toBe(0);
    expect(await deliverDueGiftCards(new Date())).toEqual({ sent: 0, failed: 0 });
    const later = new Date(active.deliverAt.getTime() + 60_000);
    expect(await deliverDueGiftCards(later)).toEqual({ sent: 1, failed: 0 });
    expect(await deliverDueGiftCards(later)).toEqual({ sent: 0, failed: 0 });
    expect(await sentToFriend()).toBe(1);
  });

  it("emails an in-person card to the buyer, and caps what one buyer spends in a day", async () => {
    await buyCard({ amountCents: 100_000, recipient: { name: "Dad", email: null } });
    const mail = await db().select().from(schema.communications).where(eq(schema.communications.kind, "gift_card"));
    expect(mail.filter((m) => m.contactAddress === "giver@example.com")).toHaveLength(2);
    await buyCard({ amountCents: 100_000, recipient: { name: "Mum", email: null } });
    const third = await beginGiftCardPurchase(purchase({ amountCents: 2_500 }));
    expect(third).toMatchObject({ ok: false });
  });
});

describe("spending a gift card on an invoice", () => {
  it("pays toward the taxed total, like a card, and leaves the rest owing", async () => {
    const active = await buyCard();
    const staff = await staffActor();
    const invoiceId = await invoice(await customer());
    const result = await redeemGiftCard({ ...base, invoiceId, code: formatGiftCardCode(active.code).toLowerCase(), idempotencyKey: "redeem_one_1", actor: staff });
    expect(result).toMatchObject({ ok: true, amountCents: 10_000, cardBalanceCents: 0, invoiceBalanceCents: 1_300, invoiceStatus: "partially_paid" });
    const inv = await invoiceRow(invoiceId);
    expect(inv).toMatchObject({ taxTreatment: "added", quotedPaymentMethod: "gift_card", taxCents: 1_300 });
    expect((await card(active.id)).balanceCents).toBe(0);
    const [payment] = await db().select().from(schema.payments).where(eq(schema.payments.invoiceId, invoiceId));
    expect(payment).toMatchObject({ provider: "gift_card", giftCardId: active.id, amountCents: 10_000, recordedByStaffId: staff.id });
  });

  it("uses only what the invoice needs and keeps the rest on the card", async () => {
    const active = await buyCard({ amountCents: 25_000 });
    const invoiceId = await invoice(await customer());
    const result = await redeemGiftCard({ ...base, invoiceId, code: active.code, idempotencyKey: "redeem_two_1", actor: { type: "customer" } });
    expect(result).toMatchObject({ ok: true, amountCents: 11_300, cardBalanceCents: 13_700, invoiceBalanceCents: 0, invoiceStatus: "paid" });
  });

  it("is a no-op when retried with the same key", async () => {
    const active = await buyCard({ amountCents: 25_000 });
    const invoiceId = await invoice(await customer());
    const args = { ...base, invoiceId, code: active.code, idempotencyKey: "redeem_retry_1", actor: { type: "customer" as const } };
    await redeemGiftCard(args);
    expect(await redeemGiftCard(args)).toMatchObject({ ok: true, newlyApplied: false, amountCents: 11_300 });
    expect((await card(active.id)).balanceCents).toBe(13_700);
    expect(await db().select().from(schema.payments).where(eq(schema.payments.invoiceId, invoiceId))).toHaveLength(1);
  });

  it("never spends the same dollars twice when two tills race", async () => {
    const active = await buyCard();
    const a = await invoice(await customer());
    const b = await invoice(await customer());
    const results = await Promise.all([
      redeemGiftCard({ ...base, invoiceId: a, code: active.code, idempotencyKey: "race_a_1", actor: { type: "customer" } }),
      redeemGiftCard({ ...base, invoiceId: b, code: active.code, idempotencyKey: "race_b_1", actor: { type: "customer" } }),
    ]);
    const applied = results.reduce((sum, r) => sum + (r.ok ? r.amountCents : 0), 0);
    expect(applied).toBe(10_000);
    expect((await card(active.id)).balanceCents).toBe(0);
    expect(results.some((r) => !r.ok && r.error.includes("no balance"))).toBe(true);
  });

  it("refuses an invoice already settled in cash without tax, a membership invoice, and unknown or voided codes", async () => {
    const active = await buyCard({ amountCents: 25_000 });
    const customerId = await customer();
    const cash = await invoice(customerId, { status: "partially_paid", taxTreatment: "none", quotedPaymentMethod: "cash", taxCents: 0, totalCents: 10_000 });
    const refused = await redeemGiftCard({ ...base, invoiceId: cash, code: active.code, idempotencyKey: "cash_1_key", actor: { type: "customer" } });
    expect(refused).toMatchObject({ ok: false });

    const member = await invoice(customerId);
    const vehicleId = newId("veh");
    await db().insert(schema.vehicles).values({ id: vehicleId, customerId, make: "Honda", model: "Civic", category: "sedan" });
    const planId = newId("mpl");
    await db().insert(schema.membershipPlans).values({ id: planId, slug: "club", name: "Club", monthlyPriceCents: 4_900 });
    const membershipId = newId("mem");
    await db().insert(schema.memberships).values({ id: membershipId, customerId, vehicleId, planId, priceCents: 4_900 });
    await db().insert(schema.membershipPeriods).values({
      id: newId("mpd"),
      membershipId,
      planId,
      periodStart: new Date(),
      periodEnd: new Date(Date.now() + 30 * 86_400_000),
      amountCents: 4_900,
      invoiceId: member,
    });
    expect(await redeemGiftCard({ ...base, invoiceId: member, code: active.code, idempotencyKey: "member_1_key", actor: { type: "customer" } })).toEqual({
      ok: false,
      error: "Gift cards can't be used for membership payments.",
    });

    const plain = await invoice(customerId);
    expect(await redeemGiftCard({ ...base, invoiceId: plain, code: "2345-6789-ABCD-EFGH", idempotencyKey: "unknown_1_key", actor: { type: "customer" } })).toMatchObject({ ok: false });
    const staff = await staffActor();
    await voidGiftCard({ giftCardId: active.id, reason: "Bought with a stolen card", staffId: staff.id });
    expect(await redeemGiftCard({ ...base, invoiceId: plain, code: active.code, idempotencyKey: "void_1_key", actor: { type: "customer" } })).toMatchObject({ ok: false });
    expect((await card(active.id))).toMatchObject({ status: "void", balanceCents: 0 });
    expect((await card(active.id)).balanceCents).toBe(0);
    expect(await db().select().from(schema.payments).where(eq(schema.payments.provider, "gift_card"))).toHaveLength(0);
  });

  it("closes a card checkout opened for the old balance", async () => {
    const active = await buyCard({ amountCents: 5_000 });
    const customerId = await customer();
    const invoiceId = await invoice(customerId);
    const opened = await beginInvoicesCheckout({ invoiceIds: [invoiceId], allowedCustomerIds: [customerId] });
    if (!opened.ok) throw new Error(opened.error);
    await redeemGiftCard({ ...base, invoiceId, code: active.code, idempotencyKey: "stale_1_key", actor: { type: "customer" } });
    const [stale] = await db().select().from(schema.paymentCheckouts).where(eq(schema.paymentCheckouts.id, opened.checkoutId));
    expect(stale.status).toBe("expired");
    const reopened = await beginInvoicesCheckout({ invoiceIds: [invoiceId], allowedCustomerIds: [customerId] });
    expect(reopened).toMatchObject({ ok: true, amountCents: 6_300 });
  });
});

describe("refunds, corrections and reports", () => {
  it("puts refunded gift card money back on the card, never out as cash", async () => {
    const active = await buyCard({ amountCents: 25_000 });
    const staff = await staffActor();
    const invoiceId = await invoice(await customer());
    await redeemGiftCard({ ...base, invoiceId, code: active.code, idempotencyKey: "refund_src_1", actor: staff });
    const payments = await db().select().from(schema.payments).where(eq(schema.payments.invoiceId, invoiceId));
    const availability = getRefundAvailability(payments, 0);
    expect(availability).toMatchObject({ cardRefundableCents: 0, manualRefundableCents: 0, giftCardRefundableCents: 11_300 });

    const result = await db().transaction(async (tx) => {
      const [inv] = await tx.select().from(schema.invoices).where(eq(schema.invoices.id, invoiceId)).for("update");
      return refundInvoiceToGiftCard(tx, { invoice: inv, amountCents: 11_300, idempotencyKey: "refund_back_1", staffId: staff.id, reason: "Job redone", currency: "CAD" });
    });
    expect(result).toMatchObject({ ok: true, status: "refunded" });
    expect((await card(active.id)).balanceCents).toBe(25_000);
    const after = await db().select().from(schema.payments).where(eq(schema.payments.invoiceId, invoiceId));
    expect(getRefundAvailability(after, 0).giftCardRefundableCents).toBe(0);
  });

  it("adjusts and voids with a reason, never below zero", async () => {
    const active = await buyCard();
    const staff = await staffActor();
    expect(await adjustGiftCard({ giftCardId: active.id, amountCents: -20_000, reason: "Oops", staffId: staff.id })).toMatchObject({ ok: false });
    expect(await adjustGiftCard({ giftCardId: active.id, amountCents: 1_500, reason: "Goodwill", staffId: staff.id })).toEqual({ ok: true, balanceCents: 11_500 });
    expect(await voidGiftCard({ giftCardId: active.id, reason: "", staffId: staff.id })).toMatchObject({ ok: false });
    expect(await voidGiftCard({ giftCardId: active.id, reason: "Chargeback", staffId: staff.id })).toEqual({ ok: true });
    const kinds = (await db().select().from(schema.giftCardEntries).where(eq(schema.giftCardEntries.giftCardId, active.id))).map((e) => [e.kind, e.amountCents]);
    expect(kinds).toEqual(expect.arrayContaining([["issue", 10_000], ["adjust", 1_500], ["void", -11_500]]));
  });

  it("counts the money once, when the card is bought, and reports sold, spent and outstanding", async () => {
    const active = await buyCard();
    const invoiceId = await invoice(await customer());
    await redeemGiftCard({ ...base, invoiceId, code: active.code, idempotencyKey: "report_1_key", actor: { type: "customer" } });
    const rows = await db().select().from(schema.payments).where(eq(schema.payments.status, "succeeded"));
    expect(summarizeRevenue(rows)).toMatchObject({ grossCents: 10_000, paymentCount: 1 });
    expect(summarizePaymentMethods(rows).map((m) => m.provider)).toEqual(["helcim"]);
    const totals = await giftCardTotals({ start: new Date(Date.now() - 86_400_000), end: new Date(Date.now() + 60_000) });
    expect(totals).toEqual({ soldCents: 10_000, soldCount: 1, redeemedCents: 10_000, outstandingCents: 0, activeCount: 1 });
  });
});
