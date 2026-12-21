import type { RoleRequestFacts } from "./recruiting-request-progress.js";

/**
 * The one count of a find-N request (P5, gap board K13): every number about it (progress.counted,
 * remaining, the stop condition, request_state, people.countedForRequest, the page header) is
 * derived from this list. Counted: this request's verified people, shown in one of its lists
 * (inRequest: after its afterRound, every list for a role-total request) or credited to it and
 * awaiting presentation. Not shown: every verified saved person the chat has not shown yet,
 * including people found beyond N that no request has credited (user decision 2026-12-09).
 */
export function requestPeople(facts: RoleRequestFacts) {
  const counted = [...facts.candidates.keys()].filter(
    (key) =>
      facts.candidates.get(key)?.state === "verified" &&
      (facts.inRequest.has(key) || facts.qualifiedAwaiting.has(key)),
  );
  const notShown = [
    ...counted.filter((key) => facts.shownInList.get(key) === null),
    ...facts.unclaimed.filter((key) => !counted.includes(key)),
  ];
  return { counted, notShown };
}
