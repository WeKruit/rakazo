-- Sole statement: CONCURRENTLY cannot run inside a transaction block. Questions the agent left
-- open after its turn ended, read by the to-do list and the role list (recruiting-today.ts, groups.ts).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "messages_open_question_idx" ON "messages" ("threadId") WHERE role = 'bot' AND blocks @> '[{"kind":"ask","heldOpen":true,"status":"pending"}]'::jsonb;
