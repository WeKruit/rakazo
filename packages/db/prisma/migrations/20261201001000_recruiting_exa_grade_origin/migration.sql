SET statement_timeout = 0;
ALTER TABLE external_effects ADD COLUMN "recruitingExaSource" boolean NOT NULL DEFAULT false;

-- Capture the origin of the catalog route, independent of its label and of anything returned
-- inside an MCP result. In particular, assigning an old server ID to Exa at a *later* revision
-- cannot establish the provenance of that server's earlier results.
CREATE FUNCTION rakazo_recruiting_exa_origin(effect_space text, effect_run text, route jsonb)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM runs owner
    WHERE owner.id=effect_run AND owner."spaceId"=effect_space
      AND route->>'connectorId'='mcp' AND route->>'toolName'='agent_run'
      AND jsonb_typeof(route->'resourceRevision')='number'
      AND route->>'resourceRevision' ~ '^[1-9][0-9]*$'
      AND (EXISTS (
        SELECT 1 FROM mcp_servers s WHERE s.id=route->>'resourceId'
          AND s."spaceId"=effect_space AND s."userId"=owner."userId"
          AND s.revision::text=route->>'resourceRevision' AND s.transport='streamable_http'
          AND s.endpoint='https://mcp.exa.ai/mcp?tools=web_search_exa,web_search_advanced_exa'
      ) OR EXISTS (
        -- recruiting-bootstrap's server-owned preset ID and serviceSignature cover the original
        -- server ID, transport, endpoint, options and revision. A user-installable plugin with
        -- an identical display name, slug or config cannot occupy this ID.
        SELECT 1 FROM capability_installs p
        WHERE p.id='recruiting-defaults-' || encode(sha256(convert_to(
          '[' || to_json(effect_space)::text || ',' || to_json(owner."userId")::text || ']','UTF8')),'hex')
          AND p."spaceId"=effect_space AND p."userId"=owner."userId"
          AND p.kind='plugin' AND p.source='builtin:recruiting' AND p.version='1'
          AND p.config#>>'{services,people-search,id}'=route->>'resourceId'
          AND p.config#>>'{services,people-search,signature}'=encode(sha256(convert_to(
            '["streamable_http","https://mcp.exa.ai/mcp?tools=web_search_exa,web_search_advanced_exa",null,[],{},{},null,true,'
            || (route->>'resourceRevision') || ']','UTF8')),'hex')
      ))
  )
$$;

CREATE FUNCTION rakazo_capture_recruiting_exa_origin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."recruitingExaSource" := rakazo_recruiting_exa_origin(
    NEW."spaceId", NEW."runId", usage_catalog_route(NEW.request));
  RETURN NEW;
END $$;

-- The route exists before dispatch; retain it even when the registration changes during the call.
CREATE TRIGGER external_effects_capture_recruiting_exa_origin
  BEFORE INSERT ON external_effects FOR EACH ROW
  WHEN (usage_catalog_route(NEW.request)->>'toolName'='agent_run')
  EXECUTE FUNCTION rakazo_capture_recruiting_exa_origin();

-- Requests and provider results remain byte-for-byte unchanged. When neither original version
-- can be verified, keep the original data available without publishing an Exa grade from it.
UPDATE external_effects e SET "recruitingExaSource"=true
WHERE usage_catalog_route(e.request)->>'toolName'='agent_run'
  AND rakazo_recruiting_exa_origin(e."spaceId", e."runId", usage_catalog_route(e.request));
