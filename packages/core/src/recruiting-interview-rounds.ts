/** The fields of a role's saved interview that its round is counted from. */
export type InterviewRoundEvent = {
  id: string;
  candidateKey?: string | null;
  kind: string;
  start: string;
  status: string | null;
};

const NOT_HELD = new Set(["cancelled", "failed"]);

/**
 * Each of a role's interviews with a candidate, numbered in time order among that candidate's
 * interviews in the role that were not cancelled or failed: the first is round 1. An interview
 * without a saved candidate, or not held, has no round. A round the recruiter recorded for an
 * interview wins over the count (`recorded`, by event id).
 */
export function interviewRounds(
  events: readonly InterviewRoundEvent[],
  recorded: ReadonlyMap<string, number> = new Map(),
): Map<string, number> {
  const byCandidate = new Map<string, InterviewRoundEvent[]>();
  for (const event of events) {
    if (event.kind !== "event" || !event.candidateKey || NOT_HELD.has(event.status ?? "")) continue;
    const list = byCandidate.get(event.candidateKey) ?? [];
    list.push(event);
    byCandidate.set(event.candidateKey, list);
  }
  const rounds = new Map<string, number>();
  for (const list of byCandidate.values()) {
    list.sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || a.id.localeCompare(b.id));
    list.forEach((event, index) => rounds.set(event.id, index + 1));
  }
  for (const [id, round] of recorded) rounds.set(id, round);
  return rounds;
}
