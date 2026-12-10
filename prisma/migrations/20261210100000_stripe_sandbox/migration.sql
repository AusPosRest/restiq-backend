-- restiq-backend#331: Test-mode restaurants run on Stripe's sandbox (a separate connected account,
-- Terminal locations and readers). Additive; the defaults keep every existing row live. The tables'
-- RLS policies are row-level, so the new columns need no policy or grant change.
ALTER TABLE "tenant_payment_accounts" ADD COLUMN "test_stripe_account_id" TEXT;
ALTER TABLE "tenant_payment_accounts" ADD COLUMN "test_card_payments_active" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "tenant_payment_accounts_test_stripe_account_id_key" ON "tenant_payment_accounts"("test_stripe_account_id");

ALTER TABLE "outlets" ADD COLUMN "test_stripe_terminal_location_id" TEXT;

ALTER TABLE "card_readers" ADD COLUMN "livemode" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "payment_intents" ADD COLUMN "livemode" BOOLEAN NOT NULL DEFAULT true;
