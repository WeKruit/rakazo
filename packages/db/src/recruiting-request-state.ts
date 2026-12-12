import type { Actor } from "@rakazo/contracts";
import { verifiedRequestCount } from "@rakazo/contracts";
import type { PrismaClient } from "./client.js";
import type { RoleRequestFacts } from "./recruiting-request-progress.js";
import { shownPeopleRecheck } from "./recruiting-assessments.js";
import { roleRequestFacts, supersededSearch } from "./recruiting-request-progress.js";

type StateDb = Pick<PrismaClient, "$queryRaw" | "user" | "recruitingCandidateOccurrence">;

/**
 * Counted: verified people of this request, shown or not (P5). Not shown: every verified saved
 * person the chat has not shown yet, including people found beyond N that no request has credited
 * (user decision 2026-12-09: they are posted and count; round J: a count-only list left such
 * people unposted). The one definition request_state and the role page's round read share.
 */
export function requestPeople(facts: RoleRequestFacts) {
  const counted = [...facts.candidates.keys()].filter(
    (key) => facts.candidates.get(key)?.state === "verified"
      && (facts.shownInList.get(key) != null || facts.qualifiedAwaiting.has(key)),
  );
  const notShown = [
    ...counted.filter((key) => facts.shownInList.get(key) === null),
    ...facts.unclaimed.filter((key) => !counted.includes(key)),
  ];
  return { counted, notShown };
}

/**
 * The role's current find-N request as one read: the server's count and the people behind it.
 * Every count an agent states comes from here (big-ask plays 12-08: notices, chat list footers and
 * list reads each carried their own snapshot, and agents reconciled them wrongly, e.g. 45 vs 81).
 */
export async function roleRequestState(
  db: StateDb,
  actor: Pick<Actor, "userId" | "spaceId">,
  roleId: string,
  detail: "concise" | "detailed" = "concise",
) {
  const facts = (await roleRequestFacts(db, actor, [roleId])).get(roleId);
  if (!facts) return null;
  const { progress } = facts;
  const keys = [...facts.candidates.keys()];
  const names = new Map<string, string>();
  if (keys.length) {
    const rows = await db.recruitingCandidateOccurrence.findMany({
      where: { roleId, candidateKey: { in: keys }, name: { not: null } },
      distinct: ["candidateKey"],
      select: { candidateKey: true, name: true },
    });
    for (const row of rows) if (row.name) names.set(row.candidateKey, row.name);
  }
  const person = (key: string) => ({
    name: names.get(key) ?? null,
    candidateKey: key,
    grade: facts.grades.get(key) ?? null,
    shownInList: facts.shownInList.get(key) ?? null,
  });
  const searching = !progress.stopped && (facts.searching || Boolean(progress.activeSearchRunId));
  // Round AM change-mid: with only `searching`, the role waited for a search started before a
  // must-have was added (the gate lets the search for the current requirements start), and people
  // that search saved afterwards were never re-checked because only the save listed who needs it.
  const [superseded, recheck] = await Promise.all([
    searching && progress.requestId
      ? supersededSearch(db, { ...actor, roleId }, progress.requestId)
      : undefined,
    shownPeopleRecheck(db, { ...actor, roleId }),
  ]);
  const { counted, notShown } = requestPeople(facts);
  const pending = keys.filter((key) => facts.candidates.get(key)?.state === "pending");
  return {
    // calibration_round names the request it serves (round G 12-09: a top-up list could not be
    // posted because no read gave the new request's id).
    requestId: progress.requestId,
    target: progress.target,
    // Named counted, not verified: the count includes people with a must-have unconfirmed (P5), and
    // agents reported a field named verified as "N 已核实" (round BI 12-11).
    counted: verifiedRequestCount(progress),
    remaining: progress.remaining,
    stopped: progress.stopped,
    searching,
    // Round BG mandarin: after the recruiter said fluency counts only once confirmed, the count was
    // already confirmed-only, but no read said so and Kruit told them the rule was not applied yet.
    ...(facts.countedOnlyOnceConfirmed.length ? { countedOnlyOnceConfirmed: facts.countedOnlyOnceConfirmed } : {}),
    ...(superseded ? { runningSearchForEarlierRequirements: true } : {}),
    ...(recheck.notStarted.length || recheck.running.length
      ? { shownNeedingRecheck: [...recheck.notStarted, ...recheck.running] }
      : {}),
    ...(recheck.finishedWithoutResult.length
      ? { shownRecheckedWithoutResult: recheck.finishedWithoutResult }
      : {}),
    ...(progress.limit ? { limit: progress.limit } : {}),
    chatLists: Math.max(0, ...[...facts.shownInList.values()].map((round) => round ?? 0)),
    qualifyingNotShownInChat: notShown.map(person),
    notCounting: pending.length,
    // How many of them a running evidence check can still decide; the rest change only on a new
    // search, a re-check or the recruiter's word.
    notCountingAwaitingChecks: facts.awaitingLanguageChecks,
    ...(detail === "detailed"
      ? {
          countedPeople: counted.map((key) => {
            const unconfirmed = facts.openRequirements.get(key) ?? [];
            return unconfirmed.length ? { ...person(key), unconfirmed } : person(key);
          }),
          notCountingPeople: pending.map((key) => ({ ...person(key), unconfirmed: facts.openRequirements.get(key) ?? [] })),
        }
      : {}),
  };
}
