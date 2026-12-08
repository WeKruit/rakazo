SET statement_timeout = 0;

-- A person's 👍 or 👎 on a reply, with the reasons and note they add. The reaction message stays
-- the conversation record the agent reads; operators count these rows across accounts.
CREATE TABLE "message_feedback" (
    "id" TEXT NOT NULL,
    "reactionMessageId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "rating" TEXT NOT NULL,
    "reasons" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "message_feedback_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "message_feedback_reactionMessageId_key" ON "message_feedback"("reactionMessageId");
CREATE INDEX "message_feedback_createdAt_id_idx" ON "message_feedback"("createdAt", "id");
CREATE INDEX "message_feedback_messageId_idx" ON "message_feedback"("messageId");

ALTER TABLE "message_feedback" ADD CONSTRAINT "message_feedback_reactionMessageId_fkey" FOREIGN KEY ("reactionMessageId") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "message_feedback" ADD CONSTRAINT "message_feedback_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Owner rows by user and Space, attached to a message the actor can see, as for other user tables.
DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
             WHERE n.nspname='public' AND f.proname='rakazo_actor_member' AND f.pronargs=0) THEN
    ALTER TABLE message_feedback ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS rakazo_actor_isolation ON message_feedback;
    CREATE POLICY rakazo_actor_isolation ON message_feedback FOR ALL
    USING ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()))
    WITH CHECK ("userId" = NULLIF(current_setting('app.user_id', true), '') AND "spaceId" = NULLIF(current_setting('app.space_id', true), '') AND (SELECT public.rakazo_actor_member()) AND EXISTS (SELECT 1 FROM messages p WHERE p.id=message_feedback."reactionMessageId") AND EXISTS (SELECT 1 FROM messages p WHERE p.id=message_feedback."messageId"));
  END IF;
END
$rls$;
