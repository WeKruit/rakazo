SET statement_timeout = 0;
BEGIN;
-- The unique receipt survives deletion of its artifact; concurrent redelivery cannot claim the part again.
CREATE TABLE received_file_receipts (
  "spaceId" text NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  "partHash" bytea NOT NULL,
  "artifactId" text UNIQUE REFERENCES artifacts(id) ON DELETE SET NULL,
  PRIMARY KEY ("spaceId", "userId", "partHash")
);
CREATE FUNCTION register_received_file() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
  INSERT INTO public.received_file_receipts ("spaceId","userId","partHash","artifactId")
  VALUES (NEW."spaceId", NEW."userId", sha256(convert_to(NEW."receivedMailSource"::text,'UTF8')), NEW.id);
  RETURN NEW;
END $$;
CREATE TRIGGER register_received_file_insert AFTER INSERT ON artifacts
FOR EACH ROW WHEN (NEW."receivedMailSource" IS NOT NULL) EXECUTE FUNCTION register_received_file();
CREATE TRIGGER register_received_file_adoption AFTER UPDATE OF "receivedMailSource" ON artifacts
FOR EACH ROW WHEN (OLD."receivedMailSource" IS NULL AND NEW."receivedMailSource" IS NOT NULL)
EXECUTE FUNCTION register_received_file();
INSERT INTO received_file_receipts ("spaceId","userId","partHash","artifactId")
SELECT "spaceId","userId",sha256(convert_to("receivedMailSource"::text,'UTF8')),id FROM artifacts
WHERE "receivedMailSource" IS NOT NULL
ON CONFLICT ("spaceId","userId","partHash") DO NOTHING;

DO $$
DECLARE grantee_name name;
BEGIN
  IF to_regprocedure('public.rakazo_actor_member()') IS NOT NULL THEN
ALTER TABLE received_file_receipts ENABLE ROW LEVEL SECURITY;
CREATE POLICY rakazo_actor_isolation ON received_file_receipts FOR ALL
USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member())
  AND ("artifactId" IS NULL OR EXISTS (SELECT 1 FROM artifacts a WHERE a.id = "artifactId" AND a."spaceId" = received_file_receipts."spaceId" AND a."userId" = received_file_receipts."userId" AND sha256(convert_to(a."receivedMailSource"::text, 'UTF8')) = "partHash")));
  END IF;
  -- Preserve existing runtime identities when upgrading an already provisioned database.
  FOR grantee_name IN
    SELECT DISTINCT r.rolname FROM pg_class c, LATERAL aclexplode(c.relacl) a
    JOIN pg_roles r ON r.oid=a.grantee
    WHERE c.oid='public.artifacts'::regclass AND a.privilege_type='INSERT' AND r.oid <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT ON public.received_file_receipts TO %I',grantee_name);
  END LOOP;
END $$;
COMMIT;
