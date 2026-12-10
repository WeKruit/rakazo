-- The Contacts page reads everything it shows from the read model: a page no longer re-merges
-- its 50 people from every source (0.7–15 s per page under row security on staging), and the
-- unfiltered total is stored with the build instead of counted on every page.
ALTER TABLE recruiting_contact_people
  ADD COLUMN linkedin_url TEXT,
  ADD COLUMN note_key TEXT,
  ADD COLUMN roles JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE recruiting_contact_people_builds ADD COLUMN people INTEGER NOT NULL DEFAULT 0;

-- Existing rows lack the new columns: every account reads as being prepared until rebuilt
-- (a waiting screen's account builds first).
DELETE FROM recruiting_contact_people_builds;
SELECT public.rakazo_queue_contact_people_build(a.user_id, a.space_id) FROM (
  SELECT DISTINCT user_id, space_id FROM recruiting_contact_people
) a;
