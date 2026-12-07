-- Every person a contact lookup answered about, not only those it found an address for: what a
-- source found, what it searched without finding, and a lookup still running. Readers ask for
-- the people on their page (by LinkedIn handle) or the addresses they hold, instead of reading
-- every lookup receipt the account ever made.
SET statement_timeout = 0;
BEGIN;
DROP TRIGGER project_found_email_insert ON external_effects;
DROP TRIGGER project_found_email_update ON external_effects;
DROP FUNCTION project_native_found_email_effect();
DROP FUNCTION recruiting_found_email_rows(external_effects);
ALTER TABLE recruiting_found_email_facts RENAME TO recruiting_contact_lookup_facts;
ALTER INDEX recruiting_found_email_owner_idx RENAME TO recruiting_contact_lookup_owner_idx;
ALTER INDEX recruiting_found_email_facts_pkey RENAME TO recruiting_contact_lookup_facts_pkey;
ALTER TABLE recruiting_contact_lookup_facts RENAME CONSTRAINT recruiting_found_email_facts_effect_id_fkey
  TO recruiting_contact_lookup_facts_effect_id_fkey;
ALTER POLICY found_email_owner_read ON recruiting_contact_lookup_facts RENAME TO contact_lookup_owner_read;
ALTER FUNCTION recruiting_found_email_body(jsonb) RENAME TO recruiting_contact_lookup_body;
ALTER TABLE recruiting_contact_lookup_facts
  ADD COLUMN person_handle text,
  ADD COLUMN lookups jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE FUNCTION recruiting_contact_lookup_rows(e external_effects)
RETURNS SETOF recruiting_contact_lookup_facts LANGUAGE sql STABLE AS $$
  WITH receipt AS (
    SELECT usage_catalog_route(e.request) AS route,
      recruiting_contact_lookup_body(COALESCE(NULLIF(e.result->'providerResult','null'::jsonb),e.result))->'people' AS people
    WHERE e.status='completed' AND jsonb_typeof(e.request)='array'
      AND CASE WHEN e.request->>1='direct' THEN jsonb_array_length(e.request)=3 AND jsonb_typeof(e.request#>'{2,args}')='object'
          ELSE jsonb_array_length(e.request)=4 AND e.request->>1 IN ('connectors_execute_tool','mcp_execute_tool')
            AND jsonb_typeof(e.request#>'{2,arguments}')='object' END
  ), observations AS (
    SELECT route, p.item, p.ordinal, left(trim(COALESCE(p.item#>>'{linkedin_url,value}',p.item->>'linkedin_url')),4000) AS url
      FROM receipt, LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(people)='array' THEN people ELSE '[]' END)
        WITH ORDINALITY p(item,ordinal)
    WHERE route->>'connectorId'='mcp' AND route->>'toolName'='native_find_emails'
      AND CASE WHEN jsonb_typeof(route->'resourceRevision')='number' THEN (route->>'resourceRevision')::numeric BETWEEN 0 AND 2147483647 AND trunc((route->>'resourceRevision')::numeric)=(route->>'resourceRevision')::numeric ELSE false END AND jsonb_typeof(route->'resourceId')='string'
  )
  SELECT e.id, o.ordinal::integer, r."spaceId", r."userId", r."threadId", o.route->>'resourceId',
         (o.route->>'resourceRevision')::numeric::integer, e."createdAt", o.url,
         CASE WHEN jsonb_typeof(o.item->'emails')='array' THEN o.item->'emails' ELSE '[]'::jsonb END,
         lower(substring(o.url from '/in/([^/?#]+)')),
         CASE WHEN jsonb_typeof(o.item->'lookups')='array' THEN o.item->'lookups' ELSE '[]'::jsonb END
    FROM observations o JOIN runs r ON r.id=e."runId" AND r."spaceId"=e."spaceId"
    WHERE o.url IS NOT NULL AND o.url <> ''
$$;

CREATE FUNCTION project_contact_lookup_effect() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  DELETE FROM public.recruiting_contact_lookup_facts WHERE effect_id=NEW.id;
  INSERT INTO public.recruiting_contact_lookup_facts SELECT * FROM public.recruiting_contact_lookup_rows(NEW);
  RETURN NULL;
END
$$;
CREATE TRIGGER project_contact_lookup_insert AFTER INSERT ON external_effects FOR EACH ROW
WHEN (NEW.status='completed' AND usage_catalog_route(NEW.request)->>'toolName'='native_find_emails')
EXECUTE FUNCTION project_contact_lookup_effect();
CREATE TRIGGER project_contact_lookup_update AFTER UPDATE OF request,result,status,"runId","spaceId","createdAt" ON external_effects FOR EACH ROW
WHEN ((OLD.status='completed' AND usage_catalog_route(OLD.request)->>'toolName'='native_find_emails')
   OR (NEW.status='completed' AND usage_catalog_route(NEW.request)->>'toolName'='native_find_emails'))
EXECUTE FUNCTION project_contact_lookup_effect();

-- Rebuild from the receipts so people without an address and every lookup outcome are present.
DELETE FROM recruiting_contact_lookup_facts;
INSERT INTO recruiting_contact_lookup_facts
SELECT f.* FROM external_effects e CROSS JOIN LATERAL recruiting_contact_lookup_rows(e) f
WHERE e.status='completed' AND usage_catalog_route(e.request)->>'toolName'='native_find_emails';

CREATE INDEX recruiting_contact_lookup_person_idx ON recruiting_contact_lookup_facts
(space_id,user_id,person_handle,created_at DESC);
COMMIT;
