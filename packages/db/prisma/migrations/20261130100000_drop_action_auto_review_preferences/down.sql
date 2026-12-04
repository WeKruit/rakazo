-- Recreates the empty table; its rows come back only from the backup.
CREATE TABLE IF NOT EXISTS "action_auto_review_preferences" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "action_auto_review_preferences_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "action_auto_review_preferences_spaceId_userId_key" ON "action_auto_review_preferences"("spaceId", "userId");

ALTER TABLE "action_auto_review_preferences" ADD CONSTRAINT "action_auto_review_preferences_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "action_auto_review_preferences" ADD CONSTRAINT "action_auto_review_preferences_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
