/**
 * Product services a role can use. Exa, Instantly and FullEnrich are platform MCP grants.
 * ContactOut and LeadMagic are deployment credentials consumed by the same email lookup.
 * Gmail and Calendar stay on the recruiter's own account. Customers never paste these keys.
 */
export const PRODUCT_LOOKUP_CREDENTIALS = [
  {
    id: "contactout",
    env: "CONTACTOUT_API_KEY",
    consumedBy: "contacts__find_emails",
    customerConfigured: false,
  },
  {
    id: "leadmagic",
    env: "LEADMAGIC_API_KEY",
    consumedBy: "contacts__find_emails",
    customerConfigured: false,
  },
] as const;

export const ACCOUNT_AUTHORIZED_PROVIDERS = ["gmail", "calendar"] as const;

/**
 * Timeout and retry are operation policies. Search reconciles uncertain dispatches in
 * packages/adapters/src/recruiting-agent-run-wait.ts (reconcileRecruitingSearchDispatches).
 * Only definite refusals resume via ../search/recruiting-assessments.ts (wakeUnsubmittedRecruitingSearches).
 * Both paths have coverage in ../search/recruiting-exa-evidence.postgres.test.ts.
 *
 * Narrower guarantees under packages/adapters/src/:
 * recruiting/candidates/contact-lookup.test.ts checks saved job reads,
 * mcp-gmail-send.test.ts checks Message-ID reconciliation and
 * instantly-native-writes.test.ts checks that a rate-limited POST is never replayed.
 */
export const PROVISIONING_LIFECYCLE = [
  {
    state: "first_entry",
    action: "grant",
    when: "No matching platform connection is stored and a role grant is missing.",
  },
  {
    state: "restart",
    action: "skip",
    when: "Every maintained grant for this role is already present.",
  },
  {
    state: "revocation",
    action: "skip",
    when: "The connection still has a saved secret and no role assignment.",
  },
  {
    state: "catalog_update",
    action: "skip-customized-endpoint",
    when: "A changed endpoint is left alone. Missing tools are added only on an unchanged grant.",
  },
  {
    state: "timeout",
    action: "read-receipt",
    when: "A paid call ended without a confirmed result. Read its receipt before another attempt.",
  },
  {
    state: "retry",
    action: "retry-unsubmitted-only",
    when: "Retry only the people or recipients the receipt shows were not submitted.",
  },
] as const;

export interface PlatformGrantInput {
  hasCrew: boolean;
  hasLead: boolean;
  mismatched: boolean;
  revoked: boolean;
  missingBotCount: number;
}

/** Whether this pass may add a platform grant. A skip leaves the account as it is. */
export function platformGrantDecision(input: PlatformGrantInput): "grant" | "skip" {
  if (!input.hasCrew || !input.hasLead) return "skip";
  if (input.mismatched || input.revoked) return "skip";
  if (input.missingBotCount === 0) return "skip";
  return "grant";
}

/** Contact lookup credentials are not connections a recruiter or a grant can create. */
export function isProductLookupCredential(slug: string): boolean {
  return PRODUCT_LOOKUP_CREDENTIALS.some((provider) => provider.id === slug);
}
