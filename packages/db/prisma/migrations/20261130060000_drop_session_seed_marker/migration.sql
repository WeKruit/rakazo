SET statement_timeout = 0;
-- The one-time history import into a new session is gone (room catch-up replaces it), and with it
-- the only reader of its "done" marker. Back up first:
--   pg_dump -t session_values --data-only
DELETE FROM "session_values" WHERE "namespace" = 'rakazo.seed';
