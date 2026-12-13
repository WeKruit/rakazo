SET statement_timeout = 0;
-- The Contacts build now treats a name that is only the person's LinkedIn address as no name
-- (the CRM's importer fills the name that way for people it has no name for). Rebuild every
-- account whose stored people show such a name.
SELECT public.rakazo_queue_contact_people_build(user_id, space_id)
FROM (
  SELECT DISTINCT user_id, space_id FROM public.recruiting_contact_people
  WHERE rtrim(lower(name), '/') = rtrim(lower(linkedin_url), '/')
) accounts;
