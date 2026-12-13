SET statement_timeout = 0;

-- An account's one free sending address is order row pack 0 (docs/superpowers/plans/2026-12-13-free-sending-address.md).
ALTER TABLE "account_mailbox_orders" ADD COLUMN "email" TEXT;
ALTER TABLE "account_mailbox_orders" ADD COLUMN "firstName" TEXT;
ALTER TABLE "account_mailbox_orders" ADD COLUMN "lastName" TEXT;
CREATE UNIQUE INDEX "account_mailbox_orders_email_key" ON "account_mailbox_orders"("email");

-- Domains of ours to open, in order, once the ordered ones are full; and whether orders are real.
ALTER TABLE "deployment_settings" ADD COLUMN "ownSendingDomains" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "deployment_settings" ADD COLUMN "mailboxOrdersLive" BOOLEAN NOT NULL DEFAULT false;
