import type { ReadRules } from "@rakazo/logging";

/**
 * Statements one request may run (data-access standard D2). A request that needs more reads a
 * stored read model or batches its reads instead. The exceptions below are the size measured on
 * stage on 2026-12-10 (5bf3685f) once a request's sequential reads share a transaction (#2194); each is debt to bring under the
 * default, and the list only shrinks.
 */
export const DEFAULT_STATEMENT_BUDGET = 40;
const STATEMENT_BUDGET_DEBT: Record<string, number> = {
  // One accountView per role view fans out per role (plan step 5: one all-roles read).
  "recruiting.accountView": 700,
  bootstrap: 100,
  "recruiting.listCandidates": 70,
  "spaces.list": 100,
  "recruiting.crmData": 90,
  "groups.page": 50,
  "recruiting.readView": 50,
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
