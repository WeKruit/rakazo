SET statement_timeout = 0;
-- The split-slot session admission was never switched on (RAKAZO_SESSION_SLOT is set nowhere).
-- A session runs in one place through its session lease alone.
DROP TABLE IF EXISTS session_admission_connections;
DROP TABLE IF EXISTS session_admissions;
DROP TABLE IF EXISTS session_admission_generations;
DROP TABLE IF EXISTS session_admission_budget;
