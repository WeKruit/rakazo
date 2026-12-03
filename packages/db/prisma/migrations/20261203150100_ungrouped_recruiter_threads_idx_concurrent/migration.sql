-- Run standalone. Find the recruiter's individual chats without reading every grouped thread.
CREATE INDEX CONCURRENTLY threads_ungrouped_recruiter
  ON threads ("spaceId", "userId", id) WHERE "groupId" IS NULL;
