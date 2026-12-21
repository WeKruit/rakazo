import { RECHECK_JOB_BATCH } from "@rakazo/adapter-kit";
import { type Actor, RECHECK_SEARCH_BATCH, RecheckSearchKeysSchema } from "@rakazo/contracts";
import { rolePreferredCriteria, shownPeopleMissingPreferences, shownPeopleRecheck } from "@rakazo/domain/search";
import type { PrismaClient } from "@rakazo/db";
import { sanitizeConnectorError } from "../../connector-safety.js";
import { savedProfileTexts } from "./rejudge-saved.js";

export type RecheckBatch = {
  roleId: string;
  candidateKeys: string[];
  evidence?: string;
  preferencesOnly?: true;
  automatic?: "saved" | "search";
};

/** Only unnamed hard checks can start a paid search. Preference checks never search. */
export async function recheckShownPeople(
  prisma: PrismaClient,
  scope: Pick<Actor, "userId" | "spaceId"> & { roleId: string },
  dispatch: (batch: RecheckBatch) => Promise<unknown>,
  signal: AbortSignal,
) {
  const { roleId } = scope;
  const { notStarted, running, finishedWithoutResult } = await shownPeopleRecheck(prisma, scope);
  const hard = new Set(notStarted);
  const preferred = await rolePreferredCriteria(prisma, roleId);
  const preferences = (await shownPeopleMissingPreferences(prisma, roleId, preferred.map(p => p.id)))
    .filter(key => !hard.has(key));
  const saved = await savedProfileTexts(prisma, scope, roleId, notStarted);
  const failures: { candidateKeys: string[]; reason: string; preferencesOnly?: true }[] = [];
  const search: string[] = [];
  for (const key of notStarted) {
    if (saved.has(key)) continue;
    if (RecheckSearchKeysSchema.element.safeParse(key).success) search.push(key);
    else failures.push({ candidateKeys: [key], reason: "No saved profile or searchable LinkedIn key." });
  }
  let submitted = 0;
  for (const [keys, automatic, preferencesOnly] of [
    [[...saved.keys()].sort(), "saved", undefined],
    [preferences, "saved", true],
    [search, "search", undefined],
  ] as const) {
    const limit = automatic === "search" ? RECHECK_SEARCH_BATCH : RECHECK_JOB_BATCH;
    for (let start = 0; start < keys.length; start += limit) {
      signal.throwIfAborted();
      const candidateKeys = keys.slice(start, start + limit);
      try {
        await dispatch({ roleId, candidateKeys, automatic, preferencesOnly });
        submitted += candidateKeys.length;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof Error && error.name === "AbortError") throw error;
        failures.push({ candidateKeys, preferencesOnly, reason: sanitizeConnectorError(error) });
      }
    }
  }
  signal.throwIfAborted();
  return { submitted, running, finishedWithoutResult, failures };
}
