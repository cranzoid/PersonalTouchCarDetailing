import { and, eq, isNull, lte, lt, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { formatCents } from "@/lib/money";
import { sendMessage } from "@/lib/messaging";
import { getSettings, type BusinessSettings } from "@/lib/settings";
import { formatInZone } from "@/lib/tz";
import { getAppBaseUrl } from "@/lib/urls";
import { formatGiftCardCode } from "./codes";
import { giftCardTerms } from "./config";

type Card = typeof schema.giftCards.$inferSelect;

/** Delivery is retried by the hourly tick this many times before staff are asked to step in. */
export const MAX_DELIVERY_ATTEMPTS = 5;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function firstName(full: string): string {
  return full.trim().split(/\s+/)[0] || full.trim();
}

function amountLabel(cents: number, currency: string): string {
  return formatCents(cents, currency).replace(/\.00$/, "");
}

/**
 * The gift card itself, as an email. Built to be printed or forwarded as it
 * is, because that is what most people do with one. Says what it is worth and
 * nothing about tax (owners' instruction, 2026-12-11).
 */
export function buildGiftCardEmail(card: Card, settings: BusinessSettings, baseUrl: string): { subject: string; text: string; html: string } {
  const amount = amountLabel(card.initialCents, card.currency);
  const code = formatGiftCardCode(card.code);
  const from = card.purchaserName.trim();
  const toSelf = !card.recipientEmail;
  const subject = toSelf
    ? `Your ${amount} ${settings.businessName} gift card for ${card.recipientName}`
    : `${firstName(from)} sent you a ${amount} gift card to ${settings.businessName}`;
  const bookUrl = `${baseUrl}/book`;
  const balanceUrl = `${baseUrl}/gift-cards/balance`;
  const terms = giftCardTerms(settings.phone);

  const text = [
    `${settings.businessName} gift card`,
    "",
    `For: ${card.recipientName}`,
    `From: ${from}`,
    `Amount: ${amount}`,
    ...(card.message ? ["", `"${card.message}"`] : []),
    "",
    `Gift card code: ${code}`,
    "",
    "How to use it:",
    `1. Book any service at ${bookUrl} or call ${settings.phone}.`,
    "2. When you pay, give us this code at the counter, or enter it on the invoice we send you to pay online.",
    "",
    `Check the balance any time: ${balanceUrl}`,
    "",
    ...terms.map((t) => `- ${t}`),
    "",
    `${settings.businessName}`,
    `${settings.addressLine1}, ${settings.city}, ${settings.province} ${settings.postalCode}`,
    settings.phone,
  ].join("\n");

  const e = escapeHtml;
  const html = `<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#F2EDE3;font-family:Helvetica,Arial,sans-serif;color:#1C2026;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#F2EDE3;padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;">
<tr><td style="background:#0B2A4A;border-radius:20px;padding:32px 28px;color:#ffffff;">
  <p style="margin:0;font-size:12px;letter-spacing:3px;text-transform:uppercase;color:#E0A93B;font-weight:bold;">Gift card</p>
  <p style="margin:10px 0 0;font-size:22px;font-weight:bold;">${e(settings.businessName)}</p>
  <p style="margin:22px 0 0;font-size:56px;line-height:1;font-weight:900;color:#ffffff;">${e(amount)}</p>
  <p style="margin:22px 0 0;font-size:15px;color:#C9D3DF;">For <strong style="color:#ffffff;">${e(card.recipientName)}</strong><br>From <strong style="color:#ffffff;">${e(from)}</strong></p>
  ${card.message ? `<p style="margin:18px 0 0;padding:14px 16px;border-left:3px solid #E0A93B;background:rgba(255,255,255,0.06);font-size:15px;line-height:1.5;color:#ffffff;font-style:italic;">${e(card.message).replaceAll("\n", "<br>")}</p>` : ""}
  <p style="margin:26px 0 6px;font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#C9D3DF;">Gift card code</p>
  <p style="margin:0;padding:14px 16px;border-radius:12px;background:#ffffff;color:#0B2A4A;font-family:'Courier New',Courier,monospace;font-size:24px;font-weight:bold;letter-spacing:2px;text-align:center;">${e(code)}</p>
</td></tr>
<tr><td style="padding:24px 8px 0;font-size:15px;line-height:1.6;">
  <p style="margin:0 0 8px;font-weight:bold;">How to use it</p>
  <ol style="margin:0 0 16px;padding-left:20px;">
    <li>Book any service at <a href="${e(bookUrl)}" style="color:#0B2A4A;">${e(bookUrl.replace(/^https?:\/\//, ""))}</a> or call ${e(settings.phone)}.</li>
    <li>When you pay, give us this code at the counter, or enter it on the invoice we send you to pay online.</li>
  </ol>
  <p style="margin:0 0 16px;">Check your balance any time at <a href="${e(balanceUrl)}" style="color:#0B2A4A;">${e(balanceUrl.replace(/^https?:\/\//, ""))}</a>.</p>
  <ul style="margin:0 0 16px;padding-left:20px;font-size:13px;color:#4A5260;">
    ${terms.map((t) => `<li>${e(t)}</li>`).join("\n    ")}
  </ul>
  <p style="margin:0;font-size:13px;color:#4A5260;">${e(settings.businessName)} · ${e(settings.addressLine1)}, ${e(settings.city)}, ${e(settings.province)} ${e(settings.postalCode)} · ${e(settings.phone)}</p>
</td></tr>
</table>
</td></tr></table>
</body></html>`;
  return { subject, text, html };
}

async function send(card: Card, to: string, settings: BusinessSettings): Promise<boolean> {
  const message = buildGiftCardEmail(card, settings, getAppBaseUrl());
  const result = await sendMessage({
    customerId: card.purchaserCustomerId,
    channel: "email",
    kind: "gift_card",
    to,
    subject: message.subject,
    body: message.text,
    html: message.html,
    relatedEntityType: "gift_card",
    relatedEntityId: card.id,
  });
  return result.sent;
}

/**
 * Emails the card to whoever it is for: the recipient, or the buyer when they
 * are giving it in person. Claims the delivery first (one conditional update),
 * so the post-payment send and the hourly tick can never both send it; a
 * failed send releases the claim for the next tick to retry.
 */
export async function deliverGiftCard(giftCardId: string, now = new Date()): Promise<"sent" | "failed" | "skipped"> {
  const [claimed] = await db()
    .update(schema.giftCards)
    .set({ deliveredAt: now, deliveryAttempts: sqlIncrement(), updatedAt: now })
    .where(
      and(
        eq(schema.giftCards.id, giftCardId),
        eq(schema.giftCards.status, "active"),
        isNull(schema.giftCards.deliveredAt),
        lte(schema.giftCards.deliverAt, now),
      ),
    )
    .returning();
  if (!claimed) return "skipped";
  const settings = await getSettings();
  let sent = false;
  try {
    sent = await send(claimed, claimed.recipientEmail ?? claimed.purchaserEmail, settings);
  } catch (error) {
    console.error(`[gift card ${claimed.id}] delivery failed`, error);
  }
  if (!sent) {
    await db()
      .update(schema.giftCards)
      .set({ deliveredAt: null, updatedAt: new Date() })
      .where(eq(schema.giftCards.id, claimed.id));
    return "failed";
  }
  return "sent";
}

function sqlIncrement() {
  // drizzle's column reference keeps the increment atomic inside the UPDATE.
  return sql`${schema.giftCards.deliveryAttempts} + 1`;
}

/** Hourly: every paid card whose delivery date has come and that has not gone out. */
export async function deliverDueGiftCards(now = new Date()): Promise<{ sent: number; failed: number }> {
  const due = await db()
    .select({ id: schema.giftCards.id })
    .from(schema.giftCards)
    .where(
      and(
        eq(schema.giftCards.status, "active"),
        isNull(schema.giftCards.deliveredAt),
        lte(schema.giftCards.deliverAt, now),
        lt(schema.giftCards.deliveryAttempts, MAX_DELIVERY_ATTEMPTS),
      ),
    )
    .limit(200);
  let sent = 0;
  let failed = 0;
  for (const { id } of due) {
    const outcome = await deliverGiftCard(id, now);
    if (outcome === "sent") sent += 1;
    if (outcome === "failed") failed += 1;
  }
  return { sent, failed };
}

/**
 * Staff resend: the same card again, to the address on file or a new one
 * (which then becomes the address on file). Not claimed — a resend is meant
 * to send even though the card went out before.
 */
export async function resendGiftCard(input: { giftCardId: string; to?: string | null }): Promise<{ ok: true } | { ok: false; error: string }> {
  const [card] = await db().select().from(schema.giftCards).where(eq(schema.giftCards.id, input.giftCardId)).limit(1);
  if (!card) return { ok: false, error: "Gift card not found." };
  if (card.status !== "active") return { ok: false, error: "Only an active gift card can be sent." };
  const settings = await getSettings();
  const to = input.to?.trim() || card.recipientEmail || card.purchaserEmail;
  const sent = await send(card, to, settings);
  if (!sent) return { ok: false, error: "The email could not be sent. Check the email settings and try again." };
  await db()
    .update(schema.giftCards)
    .set({ deliveredAt: card.deliveredAt ?? new Date(), updatedAt: new Date() })
    .where(eq(schema.giftCards.id, card.id));
  return { ok: true };
}

/** The buyer's receipt: what they bought and where it is going. Never includes the code. */
export async function sendGiftCardReceipt(giftCardId: string, now = new Date()): Promise<void> {
  const [card] = await db().select().from(schema.giftCards).where(eq(schema.giftCards.id, giftCardId)).limit(1);
  if (!card || card.status !== "active") return;
  const settings = await getSettings();
  const amount = amountLabel(card.initialCents, card.currency);
  const day = formatInZone(card.deliverAt, settings.timezone, { weekday: "long", month: "long", day: "numeric" });
  const delivery = !card.recipientEmail
    ? `The gift card is in a separate email, ready to print or forward to ${card.recipientName}.`
    : card.deliverAt.getTime() > now.getTime()
      ? `We'll email it to ${card.recipientName} at ${card.recipientEmail} on ${day}.`
      : `We've emailed it to ${card.recipientName} at ${card.recipientEmail}.`;
  const body = [
    `Hi ${firstName(card.purchaserName)},`,
    "",
    `Thank you for your order. Your ${amount} gift card for ${card.recipientName} is paid.`,
    "",
    delivery,
    "",
    `If anything needs changing, call us at ${settings.phone}.`,
    "",
    `— ${settings.businessName}`,
  ].join("\n");
  await sendMessage({
    customerId: card.purchaserCustomerId,
    channel: "email",
    kind: "gift_card",
    to: card.purchaserEmail,
    subject: `Your ${amount} gift card order — ${settings.businessName}`,
    body,
    relatedEntityType: "gift_card",
    relatedEntityId: card.id,
  });
}

/** Everything owed once a gift card purchase has committed as paid. */
export async function sendGiftCardPurchaseFollowUps(giftCardId: string, now = new Date()): Promise<void> {
  try {
    await sendGiftCardReceipt(giftCardId, now);
  } catch (error) {
    console.error(`[gift card ${giftCardId}] receipt could not be sent`, error);
  }
  await deliverGiftCard(giftCardId, now);
}
