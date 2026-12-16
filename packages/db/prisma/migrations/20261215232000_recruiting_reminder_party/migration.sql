SET statement_timeout = 0;

-- A reminder made after recommending someone says whose promise it is: chase the client's feedback
-- or update the candidate. Closing one leaves the other (plans/2026-12-15-keep-warm-and-client-handoff.md).
ALTER TABLE "recruiting_reminders" ADD COLUMN "party" TEXT;
