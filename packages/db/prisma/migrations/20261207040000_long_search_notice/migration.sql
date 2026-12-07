SET statement_timeout = 0;
-- The recruiter's standing choice for a search still running after a minute: null asks each
-- time, "email" emails them when it finishes, "wait" keeps waiting without asking.
ALTER TABLE "notification_preferences" ADD COLUMN "longSearch" TEXT;
