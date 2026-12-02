-- Group deletion checks this foreign key for every artifact in its conversation.
CREATE INDEX CONCURRENTLY "recruiting_candidate_pages_artifactId_idx"
ON "recruiting_candidate_pages"("artifactId");
