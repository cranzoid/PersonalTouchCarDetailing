-- Fix Auto Hamilton Mountain: one fleet payment covering 11 invoices was
-- recorded as Cheque, but it was taken on the card terminal. Corrected on the
-- owner's instruction, 2026-12-08.
--
-- Cheque and card terminal are both taxable (PAYMENT_METHOD_TAXABLE), so no
-- total, tax, status or payment date changes. Only the method.
--
-- WHY A MIGRATION: there is no admin screen that edits a recorded payment, and
-- the production database is reachable only from the app itself.
--
-- Narrow on purpose: this account, these invoice numbers, and only rows still
-- saying cheque. The customer id exists only in production, so this matches
-- nothing anywhere else.
WITH target AS (
  SELECT p."id" AS payment_id, i."id" AS invoice_id
  FROM "payments" p
  JOIN "invoices" i ON i."id" = p."invoice_id"
  WHERE i."customer_id" = 'cus_0s48ccgd0tv6grya3ktq'
    AND i."number" IN (1328, 1330, 1337, 1339, 1341, 1342, 1356, 1357, 1364, 1368, 1374)
    AND p."provider" = 'cheque'
    AND p."kind" = 'payment'
    AND p."status" = 'succeeded'
),
fixed_payments AS (
  UPDATE "payments"
  SET "provider" = 'card_terminal', "updated_at" = now()
  WHERE "id" IN (SELECT payment_id FROM target)
),
fixed_invoices AS (
  UPDATE "invoices"
  SET "quoted_payment_method" = 'card_terminal', "updated_at" = now()
  WHERE "id" IN (SELECT invoice_id FROM target)
    AND "quoted_payment_method" = 'cheque'
)
INSERT INTO "audit_log" ("id", "actor_type", "action", "entity_type", "entity_id", "before", "after", "reason")
SELECT
  'aud_' || substr(md5('0037:' || payment_id), 1, 20),
  'system',
  'invoice.payment_method_corrected',
  'invoice',
  invoice_id,
  jsonb_build_object('method', 'cheque', 'paymentId', payment_id),
  jsonb_build_object('method', 'card_terminal', 'paymentId', payment_id),
  'Recorded as cheque by mistake; taken on the card terminal (owner request)'
FROM target;
