BEGIN;
SET LOCAL statement_timeout = 0;

-- Stop source writes while installing maintenance and taking the backfill snapshot.
LOCK TABLE recruiting_candidate_pages, recruiting_candidate_occurrences IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE recruiting_candidates ADD COLUMN "sourcingName" text,
                                 ADD COLUMN "sourcingFirstSeenAt" timestamp(3);

-- The directory needs exactly two facts from all of a person's observations in this role.
CREATE FUNCTION recruiting_candidate_directory_sources()
RETURNS TABLE ("roleId" text, "candidateKey" text, name text, first_seen timestamp)
LANGUAGE sql STABLE AS $$
SELECT DISTINCT ON (o."roleId", o."candidateKey")
       o."roleId", o."candidateKey", o.name,
       min(p."observedAt") OVER (PARTITION BY o."roleId", o."candidateKey") AS first_seen
FROM recruiting_candidate_occurrences o
JOIN recruiting_candidate_pages p ON p."effectId" = o."pageId"
ORDER BY o."roleId", o."candidateKey", (o.name IS NULL), p."observedAt" DESC,
         o."rowIndex", o."pageId" COLLATE "C";
$$;

UPDATE recruiting_candidates c
SET "sourcingName" = d.name, "sourcingFirstSeenAt" = d.first_seen
FROM recruiting_candidate_directory_sources() d
WHERE (c."roleId", c."candidateKey") = (d."roleId", d."candidateKey");

-- Ingest locks and recomputes only affected memberships, including existing candidates
-- observed again. Cascaded deletes of the last source restore NULL without removing the contact.
CREATE FUNCTION refresh_role_candidate_directory(role_id text, person_key text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  source record;
BEGIN
  PERFORM 1 FROM recruiting_candidates
   WHERE "roleId" = role_id AND "candidateKey" = person_key FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT name, first_seen INTO source FROM recruiting_candidate_directory_sources()
   WHERE "roleId" = role_id AND "candidateKey" = person_key;
  UPDATE recruiting_candidates
     SET "sourcingName" = source.name, "sourcingFirstSeenAt" = source.first_seen
   WHERE "roleId" = role_id AND "candidateKey" = person_key
     AND ("sourcingName", "sourcingFirstSeenAt") IS DISTINCT FROM (source.name, source.first_seen);
END
$$;

CREATE FUNCTION refresh_changed_candidate_occurrences() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  affected text;
  person record;
BEGIN
  affected := CASE TG_OP
    WHEN 'INSERT' THEN 'SELECT "roleId", "candidateKey" FROM inserted'
    WHEN 'DELETE' THEN 'SELECT "roleId", "candidateKey" FROM removed'
    ELSE 'SELECT "roleId", "candidateKey" FROM inserted UNION SELECT "roleId", "candidateKey" FROM removed'
  END;
  FOR person IN EXECUTE 'SELECT DISTINCT * FROM (' || affected || ') a ORDER BY 1,2' LOOP
    PERFORM refresh_role_candidate_directory(person."roleId", person."candidateKey");
  END LOOP;
  RETURN NULL;
END
$$;

CREATE TRIGGER project_candidate_occurrence_insert AFTER INSERT ON recruiting_candidate_occurrences
REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION refresh_changed_candidate_occurrences();
CREATE TRIGGER project_candidate_occurrence_delete AFTER DELETE ON recruiting_candidate_occurrences
REFERENCING OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION refresh_changed_candidate_occurrences();
CREATE TRIGGER project_candidate_occurrence_update AFTER UPDATE ON recruiting_candidate_occurrences
REFERENCING NEW TABLE AS inserted OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION refresh_changed_candidate_occurrences();

CREATE FUNCTION refresh_candidate_page_observation() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE person record;
BEGIN
  FOR person IN SELECT DISTINCT "roleId", "candidateKey" FROM recruiting_candidate_occurrences
                  WHERE "pageId" = NEW."effectId" ORDER BY 1,2 LOOP
    PERFORM refresh_role_candidate_directory(person."roleId", person."candidateKey");
  END LOOP;
  RETURN NULL;
END
$$;
CREATE TRIGGER project_candidate_observation_update AFTER UPDATE OF "observedAt" ON recruiting_candidate_pages
FOR EACH ROW WHEN (OLD."observedAt" IS DISTINCT FROM NEW."observedAt")
EXECUTE FUNCTION refresh_candidate_page_observation();

COMMIT;
