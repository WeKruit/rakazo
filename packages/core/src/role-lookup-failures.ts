/** Email-lookup failures the role contract and the lookup share. One next step each. */
export const EMAIL_LOOKUP_FAILURES = {
  no_role: {
    code: "no_role",
    nextStep: "Open the saved role or pass the selected people.",
  },
  over_monthly_limit: {
    code: "over_monthly_limit",
    nextStep:
      "Report the unchecked count and next month's reset, and continue with addresses already held.",
  },
  not_configured: {
    code: "not_configured",
    nextStep:
      "Ask the platform administrator to check email lookup setup and assignment. Continue with addresses already held.",
  },
  unconfirmed: {
    code: "unconfirmed",
    nextStep: "Check the original lookup receipt before another lookup.",
  },
} as const;

export type EmailLookupFailureCode = keyof typeof EMAIL_LOOKUP_FAILURES;

export interface EmailLookupFailure {
  code: EmailLookupFailureCode;
  nextStep: string;
  message: string;
}

export function emailLookupFailure(code: EmailLookupFailureCode): EmailLookupFailure {
  const failure = EMAIL_LOOKUP_FAILURES[code];
  return { code, nextStep: failure.nextStep, message: `${code}: ${failure.nextStep}` };
}

/** Notices on a completed lookup. A running or unchecked person is unconfirmed, not a miss. */
export function emailLookupNotices(
  summary:
    | {
        over_monthly_limit?: readonly string[];
        still_looking?: number;
        unchecked?: number;
      }
    | null
    | undefined,
): EmailLookupFailure[] {
  if (!summary) return [];
  const notices: EmailLookupFailure[] = [];
  if (summary.over_monthly_limit?.length) notices.push(emailLookupFailure("over_monthly_limit"));
  if ((summary.still_looking ?? 0) > 0 || (summary.unchecked ?? 0) > 0)
    notices.push(emailLookupFailure("unconfirmed"));
  return notices;
}

/**
 * A lookup error the model can act on. A missing deployment credential is never a request
 * for the recruiter to connect that source.
 */
export function classifyEmailLookupError(error: unknown): EmailLookupFailure | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error.name === "AbortError") return emailLookupFailure("unconfirmed");
  const text = error.message;
  for (const code of Object.keys(EMAIL_LOOKUP_FAILURES) as EmailLookupFailureCode[]) {
    const failure = emailLookupFailure(code);
    if (text === failure.message || text === failure.nextStep) return failure;
  }
  if (
    text === "Contact enrichment is not configured on this server" ||
    (error.name === "IsolationError" && text === "MCP tool is not assigned to this bot") ||
    /(?:^|[.;:]\s+)call request_connection\b/i.test(text)
  )
    return emailLookupFailure("not_configured");
  return undefined;
}
