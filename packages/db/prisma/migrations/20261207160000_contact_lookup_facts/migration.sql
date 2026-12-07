-- Every person a contact lookup answered about, not only those it found an address for: what a
-- source found, what it searched without finding, and a lookup still running. Readers ask for
-- the people on their page (by LinkedIn handle) or the addresses they hold, instead of reading
-- every lookup receipt the account ever made.
SET statement_timeout = 0;
BEGIN;
-- The triggers on external_effects stay (dropping them would lock that table until the rebuild
-- commits); they call their functions by identity, so renaming and replacing the functions is
-- enough. Trigger names keep the old wording: project_found_email_insert/update. The rebuild
-- locks only this projection table, so a lookup finishing during it waits for the commit.
ALTER FUNCTION project_native_found_email_effect() RENAME TO project_contact_lookup_effect;
ALTER FUNCTION recruiting_found_email_rows(external_effects) RENAME TO recruiting_contact_lookup_rows;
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

-- decodeURIComponent: percent escapes as UTF-8; NULL when malformed, as the app's key is.
CREATE FUNCTION recruiting_url_decode(value text) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE bytes bytea := ''::bytea; i integer := 1; part text;
BEGIN
  WHILE i <= length(value) LOOP
    part := substr(value, i, 1);
    IF part = '%' THEN
      IF substr(value, i + 1, 2) !~ '^[0-9A-Fa-f]{2}$' THEN RETURN NULL; END IF;
      bytes := bytes || decode(substr(value, i + 1, 2), 'hex');
      i := i + 3;
    ELSE
      bytes := bytes || convert_to(part, 'UTF8');
      i := i + 1;
    END IF;
  END LOOP;
  RETURN convert_from(bytes, 'UTF8');
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END
$$;

CREATE OR REPLACE FUNCTION recruiting_contact_lookup_rows(e external_effects)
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
         lower(recruiting_url_decode(substring(o.url from '/in/([^/?#]+)'))),
         CASE WHEN jsonb_typeof(o.item->'lookups')='array' THEN o.item->'lookups' ELSE '[]'::jsonb END
    FROM observations o JOIN runs r ON r.id=e."runId" AND r."spaceId"=e."spaceId"
    WHERE o.url IS NOT NULL AND o.url <> ''
$$;

CREATE OR REPLACE FUNCTION project_contact_lookup_effect() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  DELETE FROM public.recruiting_contact_lookup_facts WHERE effect_id=NEW.id;
  INSERT INTO public.recruiting_contact_lookup_facts SELECT * FROM public.recruiting_contact_lookup_rows(NEW);
  RETURN NULL;
END
$$;

-- Rebuild from the receipts so people without an address and every lookup outcome are present.
DELETE FROM recruiting_contact_lookup_facts;
INSERT INTO recruiting_contact_lookup_facts
SELECT f.* FROM external_effects e CROSS JOIN LATERAL recruiting_contact_lookup_rows(e) f
WHERE e.status='completed' AND usage_catalog_route(e.request)->>'toolName'='native_find_emails';

CREATE INDEX recruiting_contact_lookup_person_idx ON recruiting_contact_lookup_facts
(space_id,user_id,person_handle,created_at DESC);
COMMIT;
