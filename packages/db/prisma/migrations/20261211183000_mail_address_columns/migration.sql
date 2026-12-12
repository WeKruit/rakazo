SET statement_timeout = 0;

-- Stored mail addresses for the contacted/replied counts (productMailSql). Before, every count read
-- unpacked each saved profile's JSON and each inbox message's JSON to find one address: on stage
-- that was ~48k of the ~65k buffers one Home open read, ~4 s when not cached. Generated columns
-- keep the address next to its source on every write, with the same expression the read used.

-- A message's addresses: the sender of a received message, the recipients of a sent one.
CREATE FUNCTION recruiting_mail_addresses(direction text, email jsonb) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN direction = 'received' THEN ARRAY[lower(btrim(email->>'sender'))]
    WHEN direction = 'sent' AND jsonb_typeof(email->'recipients') = 'array'
      THEN ARRAY(SELECT lower(btrim(a)) FROM jsonb_array_elements_text(email->'recipients') a)
    ELSE '{}'::text[] END
$$;

ALTER TABLE recruiting_inbox_messages
  ADD COLUMN addresses text[] GENERATED ALWAYS AS (recruiting_mail_addresses(direction, email)) STORED;

ALTER TABLE recruiting_saved_profiles
  ADD COLUMN email text GENERATED ALWAYS AS (nullif(lower(btrim(profile->>'email')), '')) STORED;
