-- Run standalone. Both directory reads resolve only effects carrying a confirmed campaign receipt.
CREATE INDEX CONCURRENTLY external_effects_confirmed_campaign_receipts
  ON external_effects ("spaceId", "runId")
  WHERE "campaignContactReceipt" IS NOT NULL;
