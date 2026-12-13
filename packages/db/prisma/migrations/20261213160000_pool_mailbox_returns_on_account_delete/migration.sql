SET statement_timeout = 0;

-- A pool mailbox goes back to the pool when its account is deleted, instead of being deleted with
-- it. The BEFORE DELETE trigger runs before the userId foreign key cascades, so only mailboxes the
-- owner assigned by hand (pooledAt null) are still removed with the account.
CREATE FUNCTION "rakazo_return_pool_mailboxes"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "sending_mailbox_assignments"
     SET "userId" = NULL, "displayName" = ''
   WHERE "userId" = OLD."id" AND "pooledAt" IS NOT NULL;
  RETURN OLD;
END;
$$;

CREATE TRIGGER "user_return_pool_mailboxes"
  BEFORE DELETE ON "user"
  FOR EACH ROW EXECUTE FUNCTION "rakazo_return_pool_mailboxes"();
