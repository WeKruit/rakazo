-- Run standalone. The recruiter's Files list: their own files, newest first, without internal copies.
CREATE INDEX CONCURRENTLY artifacts_visible_recent
  ON artifacts ("spaceId", "userId", "createdAt" DESC, id DESC) WHERE NOT "internal";
