-- Extra invoice recipients saved on a fleet account.
--
-- Additive only, by the rule every migration here follows: the staging slot
-- shares the production database and applies migrations at boot, so this lands
-- while the OLD build is still serving live traffic. Drizzle selects columns by
-- name, so that build never sees this one. ADD COLUMN with a constant default
-- is catalogue-only on Postgres 11+, so no table is rewritten, and every
-- existing customer reads back as "no extra recipients".
ALTER TABLE "customers" ADD COLUMN "invoice_cc_emails" text[] DEFAULT '{}' NOT NULL;
