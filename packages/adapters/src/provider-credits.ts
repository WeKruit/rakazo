const OUT_OF_CREDITS =
  /payment required|out of credits?|no credits?(?: left| remaining)?|insufficient (?:credits?|balance|funds)|credits? (?:exhausted|depleted|used up)|(?:credit|usage) (?:limit|quota) (?:reached|exceeded)|quota exceeded/i;

export function isOutOfCredits(errorText: string): boolean {
  // A provider can quote the original query in a different HTTP error.
  const status = /\bHTTP\s+(\d{3})\b/i.exec(errorText);
  return status ? status[1] === "402" : OUT_OF_CREDITS.test(errorText);
}

/** Model-facing: what to tell the recruiter and where to go instead. */
export const OUT_OF_CREDITS_NOTE =
  'This connection is out of credits. The failed call does not mean that no results exist.';

/** Per run: services that ran out of credits, so later calls return at once instead of failing again. */
export function createCreditGuard() {
  const exhausted = new Set<string>();
  return {
    /** A call to a service already out of credits in this run, answered without calling it. */
    refusal(service: string | undefined): { error: string } | undefined {
      return service && exhausted.has(service)
        ? { error: `Not run: ${OUT_OF_CREDITS_NOTE}` }
        : undefined;
    },
    /** The note for a failed call that ran out of credits, once per service; else undefined. */
    failed(service: string | undefined, errorText: string): string | undefined {
      // Paid search has a durable, request-specific refusal and still permits collecting prior runs.
      if (errorText.includes("People search creation refused (HTTP 402)")) return undefined;
      if (!service || exhausted.has(service) || !isOutOfCredits(errorText)) return undefined;
      exhausted.add(service);
      return OUT_OF_CREDITS_NOTE;
    },
  };
}
