SET statement_timeout = 0;

-- The judge's reading of a person's own message (frustrated, complaining). Written by the worker
-- and read by operators across accounts with the owner connection; the actor reads no rows.
CREATE TABLE "message_flags" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kinds" TEXT[],
    "notifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "message_flags_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "message_flags_messageId_key" ON "message_flags"("messageId");
CREATE INDEX "message_flags_createdAt_id_idx" ON "message_flags"("createdAt", "id");

ALTER TABLE "message_flags" ADD CONSTRAINT "message_flags_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "message_flags" ENABLE ROW LEVEL SECURITY;
