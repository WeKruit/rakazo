SET statement_timeout = 0;

-- When an account took a pool mailbox. Mail in that mailbox from before then, outside the
-- account's own campaigns, belongs to whoever used the mailbox before.
ALTER TABLE "sending_mailbox_assignments" ADD COLUMN "claimedAt" TIMESTAMP(3);

CREATE FUNCTION "rakazo_mailbox_claimed_at"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."userId" IS DISTINCT FROM OLD."userId" THEN
    NEW."claimedAt" := CASE WHEN NEW."userId" IS NULL THEN NULL ELSE CURRENT_TIMESTAMP END;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "sending_mailbox_assignments_claimed_at"
  BEFORE UPDATE OF "userId" ON "sending_mailbox_assignments"
  FOR EACH ROW EXECUTE FUNCTION "rakazo_mailbox_claimed_at"();

-- Pool mailboxes already held: their earlier untagged mail stays hidden from now on.
UPDATE "sending_mailbox_assignments" SET "claimedAt" = CURRENT_TIMESTAMP
WHERE "userId" IS NOT NULL AND "pooledAt" IS NOT NULL;
