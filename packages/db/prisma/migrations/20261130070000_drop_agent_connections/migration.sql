SET statement_timeout = 0;
-- The cross-account agent network was retired (#2071); nothing reads these rows any more.
DROP TABLE IF EXISTS "agent_connections";
