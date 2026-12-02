-- Group deletion checks this foreign key for every message in its conversation.
CREATE INDEX CONCURRENTLY "recruiting_candidates_shortlistMessageId_idx"
ON "recruiting_candidates"("shortlistMessageId");
