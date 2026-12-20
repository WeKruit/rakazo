import type {
  Actor,
  RecruitingCandidateSubsetResult,
  RecruitingCandidatesToolInput,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { readRecruitingSubsetPopulation } from "@rakazo/domain/roles";

export async function readRecruitingCandidateSubset(
  prisma: PrismaClient,
  actor: Actor,
  input: Extract<RecruitingCandidatesToolInput, { operation: "subset" }>,
): Promise<RecruitingCandidateSubsetResult> {
  const { operation, criterion, matchedKeys, otherKeys, show: _show, ...scope } = input;
  const population = await readRecruitingSubsetPopulation(prisma, actor, scope);
  const people = new Map(population.map((person) => [person.candidateKey, person]));
  const matched = new Set(matchedKeys);
  const others = new Set(otherKeys);
  for (const key of [...matched, ...others]) {
    if (!people.has(key)) throw new Error("A selected person is outside this population.");
    if (matched.has(key) && others.has(key))
      throw new Error("A person appears in both selections.");
  }
  const unresolvedKeys = [...people.keys()].filter((key) => !matched.has(key) && !others.has(key));
  const members = [...matched].map((key) => people.get(key)!);
  return {
    operation,
    ...scope,
    criterion,
    populationCount: people.size,
    members,
    otherReviewed: [...others].map((key) => people.get(key)!),
    unresolvedKeys,
    complete: unresolvedKeys.length === 0,
    count: unresolvedKeys.length === 0 ? members.length : null,
  };
}
