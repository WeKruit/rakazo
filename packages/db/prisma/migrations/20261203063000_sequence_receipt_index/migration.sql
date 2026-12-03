SET statement_timeout = 0;
BEGIN;
-- Keep only pointers. The source receipt still determines the observation, revision and permissions.
CREATE TABLE recruiting_sequence_receipts (
  effect_id text PRIMARY KEY REFERENCES external_effects(id) ON DELETE CASCADE,
  space_id text NOT NULL
);
CREATE INDEX recruiting_sequence_receipts_space ON recruiting_sequence_receipts(space_id);
CREATE FUNCTION recruiting_sequence_request(request jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT (request->>0='__rakazoCatalogTool') AND
    (CASE WHEN request->>1='direct' THEN request#>>'{2,route,toolName}' ELSE request#>>'{3,toolName}' END) IN (
      'native_instantly_get_campaign','get_campaign','native_instantly_get_campaign_analytics','get_campaign_analytics',
      'native_instantly_get_role_draft','native_instantly_create_role_draft','native_instantly_clone_role_draft','native_instantly_update_role_draft'
    )
$$;
CREATE FUNCTION project_recruiting_sequence_receipt() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.status='completed' AND public.recruiting_sequence_request(NEW.request) THEN
    INSERT INTO public.recruiting_sequence_receipts(effect_id,space_id) VALUES (NEW.id,NEW."spaceId")
    ON CONFLICT(effect_id) DO UPDATE SET space_id=EXCLUDED.space_id;
  ELSE
    DELETE FROM public.recruiting_sequence_receipts WHERE effect_id=NEW.id;
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER project_sequence_receipt_insert AFTER INSERT ON external_effects FOR EACH ROW
WHEN (NEW.status='completed' AND recruiting_sequence_request(NEW.request))
EXECUTE FUNCTION project_recruiting_sequence_receipt();
CREATE TRIGGER project_sequence_receipt_update AFTER UPDATE OF request,status,"spaceId" ON external_effects FOR EACH ROW
WHEN ((OLD.status='completed' AND recruiting_sequence_request(OLD.request))
   OR (NEW.status='completed' AND recruiting_sequence_request(NEW.request)))
EXECUTE FUNCTION project_recruiting_sequence_receipt();
INSERT INTO recruiting_sequence_receipts SELECT id,"spaceId" FROM external_effects
WHERE status='completed' AND recruiting_sequence_request(request);

ALTER TABLE recruiting_sequence_receipts ENABLE ROW LEVEL SECURITY;
CREATE POLICY sequence_receipt_source_read ON recruiting_sequence_receipts FOR SELECT USING (
  space_id=NULLIF(current_setting('app.space_id',true),'') AND
  EXISTS (SELECT 1 FROM external_effects e WHERE e.id=effect_id AND e."spaceId"=space_id)
);
DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='rakazo_actor') THEN
    GRANT SELECT ON recruiting_sequence_receipts TO rakazo_actor;
  END IF;
END $$;
COMMIT;
