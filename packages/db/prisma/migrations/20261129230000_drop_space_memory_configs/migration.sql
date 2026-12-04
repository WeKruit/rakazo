SET statement_timeout = 0;
-- The Space semantic memory provider is removed (plan 12c): nothing reads or writes these rows.
-- Each row's provider credential is deleted with it; durable memory (memory_documents) is untouched.
-- Reverse: restore 20260819054109_add_workspace_memory_config and later column changes; the
-- deleted provider credentials cannot be restored.
DELETE FROM "secrets" WHERE "id" IN (SELECT "secretId" FROM "space_memory_configs");
DROP TABLE IF EXISTS "space_memory_configs";
