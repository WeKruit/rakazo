SET statement_timeout = 0;

-- Something the team must hear about (a frustrated or complaining message, a fact an agent could
-- not find). Written by server code and read by operators across accounts with the owner
-- connection; the actor reads no rows.
CREATE TABLE "admin_flags" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "labels" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "dedupeKey" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "threadId" TEXT,
    "messageId" TEXT,
    "roleId" TEXT,
    "text" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "answer" TEXT,
    "answeredBy" TEXT,
    "answeredAt" TIMESTAMP(3),
    "notifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_flags_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "admin_flags_dedupeKey_key" ON "admin_flags"("dedupeKey");
CREATE INDEX "admin_flags_createdAt_id_idx" ON "admin_flags"("createdAt", "id");
CREATE INDEX "admin_flags_status_kind_idx" ON "admin_flags"("status", "kind");
CREATE INDEX "admin_flags_messageId_idx" ON "admin_flags"("messageId");

ALTER TABLE "admin_flags" ADD CONSTRAINT "admin_flags_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "admin_flags" ENABLE ROW LEVEL SECURITY;
