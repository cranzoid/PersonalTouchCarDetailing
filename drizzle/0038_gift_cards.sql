-- Digital gift cards (DECISIONS #60).
--
-- Additive only: two new tables and one nullable column. The staging slot
-- shares the production database and applies migrations at boot, so this lands
-- while the OLD build is still serving; that build never reads these tables and
-- selects payments' columns by name, so it does not see gift_card_id.
CREATE TABLE IF NOT EXISTS "gift_cards" (
	"id" text PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"status" text DEFAULT 'pending_payment' NOT NULL,
	"initial_cents" integer NOT NULL,
	"balance_cents" integer DEFAULT 0 NOT NULL,
	"currency" text DEFAULT 'CAD' NOT NULL,
	"purchaser_customer_id" text NOT NULL,
	"purchaser_name" text NOT NULL,
	"purchaser_email" text NOT NULL,
	"recipient_name" text NOT NULL,
	"recipient_email" text,
	"message" text,
	"deliver_at" timestamp with time zone NOT NULL,
	"delivered_at" timestamp with time zone,
	"delivery_attempts" integer DEFAULT 0 NOT NULL,
	"checkout_id" text,
	"terms_version" text DEFAULT '' NOT NULL,
	"activated_at" timestamp with time zone,
	"voided_at" timestamp with time zone,
	"void_reason" text,
	"voided_by_staff_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gift_cards_code_unique" UNIQUE("code"),
	CONSTRAINT "gift_cards_purchaser_customer_id_customers_id_fk" FOREIGN KEY ("purchaser_customer_id") REFERENCES "public"."customers"("id"),
	CONSTRAINT "gift_cards_checkout_id_payment_checkouts_id_fk" FOREIGN KEY ("checkout_id") REFERENCES "public"."payment_checkouts"("id"),
	CONSTRAINT "gift_cards_voided_by_staff_id_staff_users_id_fk" FOREIGN KEY ("voided_by_staff_id") REFERENCES "public"."staff_users"("id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "gift_card_entries" (
	"id" text PRIMARY KEY NOT NULL,
	"gift_card_id" text NOT NULL,
	"kind" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"balance_after_cents" integer NOT NULL,
	"invoice_id" text,
	"payment_id" text,
	"staff_id" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gift_card_entries_gift_card_id_gift_cards_id_fk" FOREIGN KEY ("gift_card_id") REFERENCES "public"."gift_cards"("id"),
	CONSTRAINT "gift_card_entries_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id"),
	CONSTRAINT "gift_card_entries_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id"),
	CONSTRAINT "gift_card_entries_staff_id_staff_users_id_fk" FOREIGN KEY ("staff_id") REFERENCES "public"."staff_users"("id")
);
--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "gift_card_id" text;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "payments" ADD CONSTRAINT "payments_gift_card_id_gift_cards_id_fk" FOREIGN KEY ("gift_card_id") REFERENCES "public"."gift_cards"("id");
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "gift_cards_purchaser_idx" ON "gift_cards" USING btree ("purchaser_customer_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "gift_cards_delivery_idx" ON "gift_cards" USING btree ("status","deliver_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "gift_cards_purchaser_email_idx" ON "gift_cards" USING btree ("purchaser_email","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "gift_card_entries_card_idx" ON "gift_card_entries" USING btree ("gift_card_id","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "gift_card_entries_payment_uq" ON "gift_card_entries" USING btree ("payment_id") WHERE "gift_card_entries"."payment_id" is not null;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "payments_gift_card_idx" ON "payments" USING btree ("gift_card_id");
