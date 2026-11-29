/** Replacements need complete source text; role state is authoritative, not a summary. */
export const VERBATIM_TOOL_RESULTS: ReadonlySet<string> = new Set([
  "memory",
  "recruiting_role",
  "recruiting_research",
  "recruiting_candidates",
]);
