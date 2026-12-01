SET statement_timeout = 0;

ALTER TABLE "agent_skills"
  ADD COLUMN "roleIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "enabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;

CREATE TABLE "agent_skill_revisions" (
  "skillId" TEXT NOT NULL REFERENCES "agent_skills"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "revision" INTEGER NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  "roleIds" TEXT[] NOT NULL,
  "enabled" BOOLEAN NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY ("skillId", "revision")
);

-- File registration, recruiter settings and restores all publish through this row.
CREATE FUNCTION public.archive_agent_skill_revision() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_RELID <> 'public.agent_skills'::regclass THEN RAISE EXCEPTION 'Invalid skill history source'; END IF;
  INSERT INTO public."agent_skill_revisions"
    ("skillId", "revision", "name", "description", "content", "roleIds", "enabled", "updatedAt")
    VALUES (OLD."id", OLD."revision", OLD."name", OLD."description", OLD."content", OLD."roleIds", OLD."enabled", OLD."updatedAt");
  NEW."revision" := OLD."revision" + 1;
  RETURN NEW;
END;
$$;
CREATE TRIGGER archive_agent_skill_revision BEFORE UPDATE ON "agent_skills"
  FOR EACH ROW EXECUTE FUNCTION public.archive_agent_skill_revision();
REVOKE ALL ON FUNCTION public.archive_agent_skill_revision() FROM PUBLIC;

DO $rls$
DECLARE
  reader_name name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid='public.agent_skills'::regclass AND relrowsecurity) THEN
    ALTER TABLE agent_skill_revisions ENABLE ROW LEVEL SECURITY;
    CREATE POLICY rakazo_actor_isolation ON agent_skill_revisions FOR SELECT
      USING (EXISTS (SELECT 1 FROM public.agent_skills p WHERE p.id=agent_skill_revisions."skillId"));
    -- An existing restricted deployment may grant table access individually.
    -- Keep only an explicit parent SELECT; history writes belong to the snapshot trigger.
    FOR reader_name IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c
      CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
      JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'public.agent_skills'::regclass AND a.privilege_type = 'SELECT'
        AND a.grantee <> 0 AND a.grantee <> c.relowner
    LOOP
      EXECUTE pg_catalog.format('GRANT SELECT ON TABLE public.agent_skill_revisions TO %I', reader_name);
    END LOOP;
  END IF;
END;
$rls$;

-- Previously a routine could enqueue the SDK's expanded skill body. A pending fire can only
-- recover from its owner's saved routine at the original destination. Delivered history stays intact.
WITH legacy_skill_inputs AS (
  SELECT i.id, r.prompt FROM session_inputs i
  JOIN conversation_sessions s ON s.id = i."sessionId"
  LEFT JOIN routines r ON r.id = i.payload->>'routineId'
    AND r."spaceId" = s."spaceId" AND r."userId" = s."userId" AND r."botId" = s."botId"
    AND (r."threadId" = s."threadId" OR (r."threadId" IS NULL AND EXISTS (
      SELECT 1 FROM threads t WHERE t.id = s."threadId" AND t."botId" = s."botId"
    )))
  WHERE i.kind = 'message' AND i.trigger = 'routine' AND i."deliveredAt" IS NULL
    AND i.payload->>'text' LIKE ('<skill name=% location="skills/%/SKILL.md">' || chr(10) || 'References are relative to %')
), recovered AS (
  UPDATE session_inputs i SET payload = jsonb_set(i.payload, '{text}', to_jsonb(legacy.prompt))
  FROM legacy_skill_inputs legacy WHERE i.id = legacy.id AND legacy.prompt IS NOT NULL
)
DELETE FROM session_inputs i USING legacy_skill_inputs legacy
WHERE i.id = legacy.id AND legacy.prompt IS NULL;
