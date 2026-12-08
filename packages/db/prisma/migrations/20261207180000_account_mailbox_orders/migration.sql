SET statement_timeout = 0;

-- One row per paid pack of sending mailboxes and its order (docs/superpowers/plans/2026-12-07-mailbox-purchase.md).
CREATE TABLE "account_mailbox_orders" (
    "userId" TEXT NOT NULL,
    "pack" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "domain" TEXT,
    "error" TEXT,
    "orderedAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "account_mailbox_orders_pkey" PRIMARY KEY ("userId","pack")
);

CREATE UNIQUE INDEX "account_mailbox_orders_domain_key" ON "account_mailbox_orders"("domain");

ALTER TABLE "account_mailbox_orders" ADD CONSTRAINT "account_mailbox_orders_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
