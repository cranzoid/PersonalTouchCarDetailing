import { NextResponse } from "next/server";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "@/db";
import { getStaff } from "@/lib/auth/session";
import { roleHas } from "@/lib/auth/permissions";
import { renderInvoicePdf } from "@/lib/invoice-pdf";
import { getSettings } from "@/lib/settings";
import { localDateISO } from "@/lib/tz";
import { buildZip } from "@/lib/zip";

const body = z.object({ invoiceIds: z.array(z.string().min(1).max(64)).min(1).max(200) });

/**
 * Staff-only download of several invoice PDFs as one ZIP — the same auth as the
 * single-invoice route. A POST because a fleet's selection is a long list of
 * ids; nothing is written.
 */
export async function POST(request: Request) {
  const staff = await getStaff();
  if (!staff) return new NextResponse("Unauthorized", { status: 401 });
  if (!roleHas(staff.role, "record_payments")) return new NextResponse("Forbidden", { status: 403 });

  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new NextResponse("Choose between 1 and 200 invoices", { status: 400 });
  const ids = [...new Set(parsed.data.invoiceIds)];

  const invoices = await db()
    .select({ id: schema.invoices.id, number: schema.invoices.number })
    .from(schema.invoices)
    .where(inArray(schema.invoices.id, ids))
    .orderBy(schema.invoices.number);
  // All or nothing: a ZIP quietly missing a bill reads as the full set.
  if (invoices.length !== ids.length) return new NextResponse("Invoice not found", { status: 404 });

  // One at a time, so a long selection does not hold every database connection.
  const files: { name: string; data: Buffer }[] = [];
  for (const invoice of invoices) {
    const pdf = await renderInvoicePdf(invoice.id);
    if (!pdf) return new NextResponse("Invoice not found", { status: 404 });
    files.push({ name: `INV-${invoice.number}.pdf`, data: pdf });
  }

  const settings = await getSettings();
  const filename = `invoices-${localDateISO(settings.timezone)}.zip`;

  return new NextResponse(new Uint8Array(buildZip(files)), {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
