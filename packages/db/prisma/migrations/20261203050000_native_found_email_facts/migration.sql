SET statement_timeout = 0;
BEGIN;
CREATE TABLE recruiting_found_email_facts (
  effect_id text NOT NULL REFERENCES external_effects(id) ON DELETE CASCADE,
  ordinal integer NOT NULL,
  space_id text NOT NULL,
  user_id text NOT NULL,
  thread_id text NOT NULL,
  server_id text NOT NULL,
  server_revision integer NOT NULL,
  created_at timestamp(3) NOT NULL,
  linkedin_url text NOT NULL,
  emails jsonb NOT NULL,
  PRIMARY KEY (effect_id,ordinal)
);
CREATE INDEX recruiting_found_email_owner_idx ON recruiting_found_email_facts
(space_id,user_id,server_id,server_revision,created_at DESC,effect_id DESC,ordinal);

-- The MCP reader rejects inconsistent structured and text copies of the same result.
CREATE FUNCTION recruiting_found_email_body(envelope jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE body jsonb; block jsonb; parsed jsonb;
BEGIN
  IF envelope ? 'structuredContent' THEN
    body := envelope->'structuredContent';
    IF jsonb_typeof(body) <> 'object' THEN RETURN NULL; END IF;
  END IF;
  IF jsonb_typeof(envelope->'content')='array' THEN
    FOR block IN SELECT value FROM jsonb_array_elements(envelope->'content') LOOP
      IF block->>'type' IS DISTINCT FROM 'text' OR jsonb_typeof(block->'text') IS DISTINCT FROM 'string' THEN CONTINUE; END IF;
      BEGIN
        parsed := (block->>'text')::jsonb;
      EXCEPTION WHEN invalid_text_representation THEN CONTINUE;
      END;
      IF jsonb_typeof(parsed) <> 'object' THEN CONTINUE; END IF;
      IF body IS NOT NULL AND body <> parsed THEN RETURN NULL; END IF;
      body := parsed;
    END LOOP;
  END IF;
  RETURN body;
END
$$;

CREATE FUNCTION recruiting_found_email_rows(e external_effects)
RETURNS SETOF recruiting_found_email_facts LANGUAGE sql STABLE AS $$
  WITH receipt AS (
    SELECT usage_catalog_route(e.request) AS route,
      recruiting_found_email_body(COALESCE(NULLIF(e.result->'providerResult','null'::jsonb),e.result))->'people' AS people
    WHERE e.status='completed' AND jsonb_typeof(e.request)='array'
      AND CASE WHEN e.request->>1='direct' THEN jsonb_array_length(e.request)=3 AND jsonb_typeof(e.request#>'{2,args}')='object'
          ELSE jsonb_array_length(e.request)=4 AND e.request->>1 IN ('connectors_execute_tool','mcp_execute_tool')
            AND jsonb_typeof(e.request#>'{2,arguments}')='object' END
  ), observations AS (
    SELECT route, p.item, p.ordinal, COALESCE(p.item#>>'{linkedin_url,value}',p.item->>'linkedin_url') AS url
      FROM receipt, LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(people)='array' THEN people ELSE '[]' END)
        WITH ORDINALITY p(item,ordinal)
    WHERE route->>'connectorId'='mcp' AND route->>'toolName'='native_find_emails'
      AND CASE WHEN jsonb_typeof(route->'resourceRevision')='number' THEN (route->>'resourceRevision')::numeric BETWEEN 0 AND 2147483647 AND trunc((route->>'resourceRevision')::numeric)=(route->>'resourceRevision')::numeric ELSE false END AND jsonb_typeof(route->'resourceId')='string'
  )
  SELECT e.id, o.ordinal::integer, r."spaceId", r."userId", r."threadId", o.route->>'resourceId',
         (o.route->>'resourceRevision')::numeric::integer, e."createdAt", left(trim(o.url),4000), o.item->'emails'
    FROM observations o JOIN runs r ON r.id=e."runId" AND r."spaceId"=e."spaceId"
    WHERE o.url IS NOT NULL AND CASE WHEN jsonb_typeof(o.item->'emails')='array'
      THEN jsonb_array_length(o.item->'emails')>0 ELSE false END
$$;

CREATE FUNCTION project_native_found_email_effect() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  DELETE FROM public.recruiting_found_email_facts WHERE effect_id=NEW.id;
  INSERT INTO public.recruiting_found_email_facts SELECT * FROM public.recruiting_found_email_rows(NEW);
  RETURN NULL;
END
$$;
CREATE TRIGGER project_found_email_insert AFTER INSERT ON external_effects FOR EACH ROW
WHEN (NEW.status='completed' AND usage_catalog_route(NEW.request)->>'toolName'='native_find_emails')
EXECUTE FUNCTION project_native_found_email_effect();
CREATE TRIGGER project_found_email_update AFTER UPDATE OF request,result,status,"runId","spaceId","createdAt" ON external_effects FOR EACH ROW
WHEN ((OLD.status='completed' AND usage_catalog_route(OLD.request)->>'toolName'='native_find_emails')
   OR (NEW.status='completed' AND usage_catalog_route(NEW.request)->>'toolName'='native_find_emails'))
EXECUTE FUNCTION project_native_found_email_effect();

INSERT INTO recruiting_found_email_facts
SELECT f.* FROM external_effects e CROSS JOIN LATERAL recruiting_found_email_rows(e) f
WHERE e.status='completed' AND usage_catalog_route(e.request)->>'toolName'='native_find_emails';

ALTER TABLE recruiting_found_email_facts ENABLE ROW LEVEL SECURITY;
CREATE POLICY found_email_owner_read ON recruiting_found_email_facts FOR SELECT USING (
  user_id=NULLIF(current_setting('app.user_id',true),'') AND space_id=NULLIF(current_setting('app.space_id',true),'')
  AND EXISTS (SELECT 1 FROM space_members m WHERE m."spaceId"=space_id AND m."userId"=user_id)
);
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT SELECT ON recruiting_found_email_facts TO rakazo_actor;
  END IF;
END $$;
COMMIT;
