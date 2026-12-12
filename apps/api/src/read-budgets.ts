import type { ReadRules } from "@rakazo/logging";

/**
 * Statements one request may run (data-access standard D2). A request that needs more reads a
 * stored read model or batches its reads instead. The exceptions below are the largest size seen
 * on stage between 21:30 and 23:00 UTC on 2026-12-11 (3,884 requests, three test rounds), rounded
 * up (spaces.list ran 71 right after a deploy on 12-12); each is debt to bring under the default,
 * and the list only shrinks.
 */
export const DEFAULT_STATEMENT_BUDGET = 40;
const STATEMENT_BUDGET_DEBT: Record<string, number> = {
  // Legacy per-role contacts and sequence views; the pages now use their own reads.
  "recruiting.accountView": 700,
  bootstrap: 95,
  "recruiting.listCandidates": 50,
  "spaces.list": 80,
  "recruiting.crmData": 60,
};

/**
 * Procedures that still wait on an outside service while answering (D3); each moves to a synced
 * table and leaves this list (read-path plan steps 2 and 6).
 */
const PROVIDER_READ_DEBT = [
  // Role page CRM records, read live from the CRM's MCP.
  "recruiting.crmData",
  // Inbox and interview views refresh mail and calendar while answering.
  "recruiting.accountView",
  "recruiting.correspondence",
  // Home's campaign interest and bookings.
  "recruiting.overview",
  "recruiting.roleCampaign",
] as const;

export function readRules(enforce: boolean): ReadRules {
  return {
    statementBudget: (procedure) => STATEMENT_BUDGET_DEBT[procedure] ?? DEFAULT_STATEMENT_BUDGET,
    providerReads: new Set(PROVIDER_READ_DEBT),
    enforce,
  };
}
