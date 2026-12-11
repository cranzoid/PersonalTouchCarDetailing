import { NextResponse } from "next/server";
import { generateRecurringBills } from "@/lib/books";
import { syncOverdueInvoices } from "@/lib/invoices";
import {
  sendDueAppointmentReminders,
  sendDueReviewRequests,
  sendDueMaintenanceReminders,
  sendDueOfferClaimReminders,
} from "@/lib/scheduling";
import { getPool } from "@/db";
import { pruneExpiredRateLimits } from "@/lib/rate-limit";
import { reconcileOpenCheckouts } from "@/lib/payments";
import { runMembershipBilling } from "@/lib/memberships/billing";
import { deliverDueGiftCards } from "@/lib/gift-cards/notify";

const CRON_ADVISORY_LOCK = 7_214_031;

/**
 * Single scheduled-task entry point. Point one external scheduler (system
 * cron, Vercel Cron, etc.) at this URL on a timer — e.g. hourly — with
 * `Authorization: Bearer $CRON_SECRET`. Runs every time-driven background
 * task the app needs: overdue invoice status flips, appointment reminders,
 * post-payment review requests, and maintenance reminders. The admin/portal
 * invoice pages also flip overdue status opportunistically on read, so that
 * one task is a robustness net for invoices nobody views — the others have
 * no on-read equivalent and depend entirely on this endpoint running.
 *
 * Recurring bill generation is safe to run hourly: it is idempotent against a
 * unique index, so the first tick of a month creates the rows and every later
 * tick does nothing.
 */
async function runTick(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return new NextResponse("CRON_SECRET not configured", { status: 501 });

  const auth = req.headers.get("authorization");
  if (auth !== `Bearer ${secret}`) return new NextResponse("Unauthorized", { status: 401 });

  // Hold a Postgres session-level advisory lock for the full tick. This works
  // across app instances and prevents overlapping schedulers from selecting
  // and sending the same reminder before either one stamps its record.
  const client = await getPool().connect();
  try {
    const lock = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock($1) AS acquired",
      [CRON_ADVISORY_LOCK],
    );
    if (!lock.rows[0]?.acquired) {
      return NextResponse.json({ ok: true, skipped: "another tick is already running" });
    }

    const overdueInvoices = await syncOverdueInvoices();
    const appointmentReminders = await sendDueAppointmentReminders();
    const reviewRequests = await sendDueReviewRequests();
    const maintenanceReminders = await sendDueMaintenanceReminders();
    const offerClaims = await sendDueOfferClaimReminders();
    const recurringBills = await generateRecurringBills();
    const expiredRateLimitBuckets = await pruneExpiredRateLimits();
    // Card payments first: a checkout a browser abandoned mid-payment is
    // settled with Helcim before billing looks at what is still owed.
    const checkouts = await runGuarded("checkouts", () => reconcileOpenCheckouts());
    const memberships = await runGuarded("memberships", () => runMembershipBilling());
    // After checkouts: a gift card paid in an abandoned tab is settled above,
    // then emailed here if its delivery day has come.
    const giftCards = await runGuarded("gift cards", () => deliverDueGiftCards());

    return NextResponse.json({
      ok: true,
      overdueInvoices: overdueInvoices.length,
      appointmentReminders,
      reviewRequests,
      maintenanceReminders,
      offerClaimReminders: offerClaims.sent,
      offerClaimsExpired: offerClaims.expired,
      recurringBills,
      expiredRateLimitBuckets,
      checkouts,
      memberships,
      giftCards,
    });
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [CRON_ADVISORY_LOCK]).catch(() => undefined);
    client.release();
  }
}

/**
 * Payment work talks to Helcim over the network. One failing call must not
 * stop the rest of the tick (reminders, bills), and its error is reported in
 * the tick's JSON rather than swallowed.
 */
async function runGuarded<T>(label: string, task: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await task();
  } catch (error) {
    console.error(`[cron] ${label} failed`, error);
    return { error: error instanceof Error ? error.message : "failed" };
  }
}

/** Vercel Cron invokes GET; system cron/curl integrations may use POST. */
export const GET = runTick;
export const POST = runTick;
