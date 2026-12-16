SET statement_timeout = 0;

-- "Remind me if no reply" conditions on reminders, and "no reply needed" on inbox threads
-- (docs/superpowers/plans/2026-12-15-today-and-no-reply-reminders.md).
ALTER TABLE "recruiting_reminders"
  ADD COLUMN "threadKey" TEXT,
  ADD COLUMN "contactEmail" TEXT,
  ADD COLUMN "sentAt" TIMESTAMP(3),
  ADD COLUMN "waitBusinessDays" INTEGER,
  ADD COLUMN "timeZone" TEXT,
  ADD COLUMN "outcome" TEXT;

CREATE INDEX "recruiting_reminders_roleId_threadKey_idx" ON "recruiting_reminders"("roleId", "threadKey");

ALTER TABLE "recruiting_inbox_cursors" ADD COLUMN "handled_at" TIMESTAMP(3);
