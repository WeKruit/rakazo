SET statement_timeout = 0;
BEGIN;
-- A nullable column keeps the receipt's actor policy and source lifecycle. Only relevant
-- historical rows are touched; unrelated provider payloads are never copied or rewritten.
ALTER TABLE external_effects ADD COLUMN "campaignContactReceipt" jsonb;

CREATE FUNCTION campaign_contact_receipt(kind text, status text, request jsonb, result jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE
  payload jsonb;
  campaign text;
  connection text;
  named jsonb;
  deliveries jsonb;
BEGIN
  IF status <> 'completed' OR kind NOT IN
    ('instantly__instantly__activate_campaign','instantly__instantly__get_campaign')
    OR result#>>'{structuredContent,source}' IS DISTINCT FROM 'local_native_instantly_rest'
  THEN RETURN NULL; END IF;
  payload := result#>'{structuredContent,result}';
  campaign := payload->>'campaignId';
  IF kind = 'instantly__instantly__get_campaign' THEN
    campaign := coalesce(payload->>'id',campaign);
    connection := coalesce(request#>>'{2,route,resourceId}',request#>>'{3,resourceId}');
    IF connection IS NULL THEN RETURN NULL; END IF;
  END IF;
  IF campaign IS NULL THEN RETURN NULL; END IF;
  named := CASE WHEN kind = 'instantly__instantly__activate_campaign' THEN
      CASE WHEN jsonb_typeof(request->'recipients')='array' THEN request->'recipients'
           WHEN jsonb_typeof(payload->'recipients')='array' THEN payload->'recipients' END END;
  SELECT jsonb_object_agg(s.key,s.value) INTO deliveries FROM jsonb_each_text(
    CASE WHEN jsonb_typeof(payload->'emailedAt')='object' THEN payload->'emailedAt' ELSE '{}'::jsonb END
  ) s WHERE payload->'emailed' ? s.key AND pg_input_is_valid(s.value,'timestamp with time zone');
  IF coalesce(jsonb_array_length(named),0)=0 AND deliveries IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_strip_nulls(jsonb_build_object('campaign',campaign,'connection',connection,
      'named',named,'delivered',deliveries));
END;
$$;

CREATE FUNCTION set_campaign_contact_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."campaignContactReceipt" := campaign_contact_receipt(NEW.kind,NEW.status,NEW.request,NEW.result);
  RETURN NEW;
END;
$$;
CREATE TRIGGER project_campaign_contact_receipt BEFORE INSERT OR UPDATE OF kind,status,request,result,"campaignContactReceipt"
ON external_effects FOR EACH ROW EXECUTE FUNCTION set_campaign_contact_receipt();

UPDATE external_effects SET "campaignContactReceipt"=NULL
WHERE status='completed' AND kind IN ('instantly__instantly__activate_campaign','instantly__instantly__get_campaign')
  AND result#>>'{structuredContent,source}'='local_native_instantly_rest';
COMMIT;
