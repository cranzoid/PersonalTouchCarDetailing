import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq, sql } from "drizzle-orm";

const staff = vi.hoisted(() => ({
  id: "usr_fleet_emails_test",
  name: "Test Owner",
  email: "fleet-emails@example.com",
  role: "owner" as const,
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/session", () => ({
  requireStaff: vi.fn(async () => staff),
  AuthError: class AuthError extends Error {},
}));

import { db, getPool, schema } from "../src/db";
import { newId } from "../src/lib/id";
import { invoiceEmailRecipients, MAX_ACCOUNT_INVOICE_EMAILS } from "../src/lib/email";
import { sendInvoiceReceipt } from "../src/lib/invoices";
import { sendInvoiceAction } from "../src/app/admin/(app)/invoices/actions";
import {
  anonymizeCustomerAction,
  createFleetCustomerAction,
  updateCustomerAction,
} from "../src/app/admin/(app)/customers/actions";

describe("invoiceEmailRecipients", () => {
  const fleet = {
    email: "owner@fleet.com",
    customerType: "business",
    invoiceCcEmails: ["accounts@fleet.com"],
  };

  it("copies the saved addresses, then the one-off CC, without duplicates", () => {
    expect(invoiceEmailRecipients(fleet, ["Accounts@Fleet.com", "boss@fleet.com", "owner@fleet.com"])).toEqual({
      to: "owner@fleet.com",
      cc: ["accounts@fleet.com", "boss@fleet.com"],
    });
  });

  it("ignores a saved list on an individual", () => {
    expect(invoiceEmailRecipients({ ...fleet, customerType: "individual" }, [])).toEqual({
      to: "owner@fleet.com",
      cc: [],
    });
  });

  it("promotes the first saved address when the account has no main email", () => {
    expect(
      invoiceEmailRecipients({ ...fleet, email: null, invoiceCcEmails: ["a@fleet.com", "b@fleet.com"] }, []),
    ).toEqual({ to: "a@fleet.com", cc: ["b@fleet.com"] });
  });
});

describe("saved fleet invoice emails", () => {
  beforeEach(async () => {
    await db().execute(sql`TRUNCATE communications, message_templates, invoices, access_tokens, customers, leads,
      audit_log, staff_users, invoice_counters CASCADE`);
    await db().insert(schema.staffUsers).values({
      id: staff.id, name: staff.name, email: staff.email, passwordHash: "x", role: staff.role,
    });
    await db().insert(schema.messageTemplates).values(
      ["invoice_sent", "receipt"].map((key) => ({
        id: newId("tpl"), key, channel: "email", subject: "Hello", body: "Hi {{firstName}}", active: true,
      })),
    );
  });

  afterAll(async () => {
    await getPool().end();
  });

  async function createFleet(invoiceCcEmails: string[]) {
    const created = await createFleetCustomerAction({
      companyName: "Acme Haulage",
      firstName: "Sam",
      lastName: "Fleet",
      email: "sam@acme.com",
      phone: "",
      preferredContact: "email",
      invoiceCcEmails,
    });
    if (!created.ok) throw new Error(created.error);
    return created.customerId;
  }

  async function addInvoice(customerId: string, number: number) {
    const id = newId("inv");
    await db().insert(schema.invoices).values({
      id, number, customerId, status: "draft", taxRateBp: 1300, totalCents: 10000,
    });
    return id;
  }

  const messages = () => db().select().from(schema.communications).orderBy(asc(schema.communications.createdAt));
  const customerRow = async (id: string) =>
    (await db().select().from(schema.customers).where(eq(schema.customers.id, id)))[0];

  function profile(customerId: string, extra: Record<string, unknown>) {
    return {
      customerId,
      firstName: "Sam",
      lastName: "Fleet",
      email: "sam@acme.com",
      phone: "",
      preferredContact: "email",
      customerType: "business",
      companyName: "Acme Haulage",
      tags: ["fleet"],
      notes: "",
      marketingConsent: false,
      ...extra,
    };
  }

  it("stores a cleaned list, dropping blanks, duplicates and the main email", async () => {
    const id = await createFleet([" Accounts@Acme.com ", "accounts@acme.com", "SAM@acme.com", ""]);
    expect((await customerRow(id)).invoiceCcEmails).toEqual(["accounts@acme.com"]);
  });

  it("refuses a bad address by name and a list over the limit", async () => {
    const id = await createFleet([]);
    const bad = await updateCustomerAction(profile(id, { invoiceCcEmails: ["accounts@acme"] }));
    expect(bad).toEqual({ ok: false, error: '"accounts@acme" is not a valid email address' });
    const many = Array.from({ length: MAX_ACCOUNT_INVOICE_EMAILS + 1 }, (_, i) => `p${i}@acme.com`);
    expect((await updateCustomerAction(profile(id, { invoiceCcEmails: many }))).ok).toBe(false);
    expect((await customerRow(id)).invoiceCcEmails).toEqual([]);
  });

  it("keeps the list when a save leaves it out, and clears it for an individual", async () => {
    const id = await createFleet(["accounts@acme.com"]);
    await updateCustomerAction(profile(id, {}));
    expect((await customerRow(id)).invoiceCcEmails).toEqual(["accounts@acme.com"]);
    await updateCustomerAction(profile(id, { customerType: "individual", invoiceCcEmails: ["accounts@acme.com"] }));
    expect((await customerRow(id)).invoiceCcEmails).toEqual([]);
  });

  it("copies them on every send without anyone typing a CC", async () => {
    const id = await createFleet(["accounts@acme.com", "boss@acme.com"]);
    const invoiceId = await addInvoice(id, 7001);

    const sent = await sendInvoiceAction({ invoiceId });
    expect(sent.ok && sent.cc).toEqual(["accounts@acme.com", "boss@acme.com"]);
    const [message] = await messages();
    expect(message.contactAddress).toBe("sam@acme.com");
    expect(message.cc).toEqual(["accounts@acme.com", "boss@acme.com"]);
  });

  it("stores only the one-off CC on the invoice, so a removed address stops", async () => {
    const id = await createFleet(["accounts@acme.com"]);
    const invoiceId = await addInvoice(id, 7002);
    await sendInvoiceAction({ invoiceId, cc: ["accounts@acme.com", "extra@acme.com"] });
    const [invoice] = await db().select().from(schema.invoices).where(eq(schema.invoices.id, invoiceId));
    expect(invoice.ccEmails).toEqual(["extra@acme.com"]);

    await updateCustomerAction(profile(id, { invoiceCcEmails: [] }));
    await sendInvoiceReceipt(invoiceId, 10000);
    const receipt = (await messages()).find((message) => message.kind === "receipt");
    expect(receipt?.cc).toEqual(["extra@acme.com"]);
  });

  it("copies them on the receipt, even for an invoice that was never sent", async () => {
    const id = await createFleet(["accounts@acme.com"]);
    const invoiceId = await addInvoice(id, 7003);
    await sendInvoiceReceipt(invoiceId, 10000);
    const [receipt] = await messages();
    expect(receipt.cc).toEqual(["accounts@acme.com"]);
  });

  it("forgets them when the customer is anonymized", async () => {
    const id = await createFleet(["accounts@acme.com"]);
    const result = await anonymizeCustomerAction({ customerId: id, confirmation: "ANONYMIZE", reason: "Asked to" });
    expect(result.ok).toBe(true);
    expect((await customerRow(id)).invoiceCcEmails).toEqual([]);
  });
});
