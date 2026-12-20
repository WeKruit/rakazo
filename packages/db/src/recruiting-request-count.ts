import type { RoleRequestFacts } from "./recruiting-request-progress.js";

/**
 * The one count of a find-N request (P5, gap board K13): every number about it (progress.counted,
 * remaining, the stop condition, request_state, people.countedForRequest, the page header) is
 * derived from this list. Counted: this request's verified people, shown in one of its lists
 * (inRequest: after its afterRound, every list for a role-total request), credited to it and
 * awaiting presentation, or saved to Results and credited to no request (user 12-19: the Results
 * table is enough; a person need not be listed in the chat to count). Not shown: the counted
 * people the chat has not shown yet.
 */
export function requestPeople(facts: RoleRequestFacts) {
  const unclaimed = new Set(facts.unclaimed);
  const counted = [...facts.candidates.keys()].filter(
    (key) =>
      facts.candidates.get(key)?.state === "verified" &&
      (facts.inRequest.has(key) || facts.qualifiedAwaiting.has(key) || unclaimed.has(key)),
  );
  const notShown = counted.filter((key) => facts.shownInList.get(key) === null);
  return { counted, notShown };
}
