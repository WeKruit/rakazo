SET statement_timeout = 0;
-- Tables and a column nothing reads any more (plan step 10, audit 11 D14 and D16):
-- agent_homes: replaced by computers.homeRevision, no reader or writer.
-- browser_profiles: written once per bot, never read; the writer was removed first.
-- recruiting_overview_snapshots: Home's last numbers live in the browser now.
-- runs.checkinReplyIds: reply check-ins keep their ids on session_inputs.payload.
-- Back up these tables before applying; down.sql restores the structure (not the rows).
DROP TABLE IF EXISTS "agent_homes";
DROP TABLE IF EXISTS "browser_profiles";
DROP TABLE IF EXISTS "recruiting_overview_snapshots";
ALTER TABLE "runs" DROP COLUMN IF EXISTS "checkinReplyIds";
