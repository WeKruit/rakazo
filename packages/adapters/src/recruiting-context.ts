import type { RecruitingSearchQualityOutput } from "@rakazo/contracts";
import type { RecruitingVerdictFacet, RecruitingVerdictPatterns } from "@rakazo/db";
import type { LoadedAgentMemoryContext } from "./memory-context.js";

export type RecruitingContextRun = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string;
  threadId: string;
  sourceMessageId?: string | null;
};

export type RecruitingContextManifest = {
  version: 1;
  roleId: string;
  roleRevisionId: string;
  roleRevision: number;
  actor: { spaceId: string; userId: string };
  runId: string;
  threadId: string;
  botId: string;
  roleText: string;
  memory: LoadedAgentMemoryContext;
  text: string;
  placement: "instructions" | "tool_result";
  reason: string;
  sourceMessageId: string | null;
};

/**
 * The recruiter's verdicts so far as one line, so the agent can tell whether its searches are
 * getting closer to what the recruiter wants. Nothing when there is no verdict yet.
 */
export function searchQualityText(quality: RecruitingSearchQualityOutput): string | undefined {
  if (!quality.goodExample && !quality.notFit) return undefined;
  const rounds = quality.rounds
    .filter((round) => round.goodExample || round.notFit)
    .map(
      (round) =>
        `round ${round.round}: ${round.goodExample} good examples, ${round.notFit} not a fit of ${round.shown} shown`,
    );
  const latest = quality.rounds.at(-1);
  const worse = latest && !latest.accepted && latest.notFit > latest.goodExample;
  return [
    `Search quality from the recruiter's latest verdict per person: ${[
      ...rounds,
      `all people on this role: ${quality.goodExample} good examples, ${quality.notFit} not a fit`,
    ].join("; ")}.`,
    worse ? "The latest round has more people the recruiter turned down than praised." : "",
  ]
    .filter(Boolean)
    .join(" ");
}

const FACET_LABEL: Record<RecruitingVerdictFacet["facet"], string> = {
  company: "company",
  title: "title",
  school: "school",
  major: "major",
};

/** A value shared by one person is not a pattern. */
const PATTERN_MIN_PEOPLE = 2;

function facetLine(facets: RecruitingVerdictFacet[], fit: RecruitingVerdictFacet["fit"]) {
  const shown = facets.filter((item) => item.fit === fit && item.people >= PATTERN_MIN_PEOPLE);
  return (["company", "title", "school", "major"] as const)
    .flatMap((facet) => {
      const values = shown.filter((item) => item.facet === facet);
      return values.length
        ? [
            `${FACET_LABEL[facet]} ${values.map((item) => `${item.value} (${item.people})`).join(", ")}`,
          ]
        : [];
    })
    .join("; ");
}

function scopeLine(label: string, facets: RecruitingVerdictFacet[]) {
  const praised = facetLine(facets, "good_example");
  const turnedDown = facetLine(facets, "not_fit");
  if (!praised && !turnedDown) return undefined;
  return `${label}: ${[praised && `praised: ${praised}`, turnedDown && `turned down: ${turnedDown}`].filter(Boolean).join(". ")}.`;
}

/**
 * What the people the recruiter praised and turned down share (current company and title,
 * schools, majors), on this role and across all of their roles. Background for wording the next
 * search, never a requirement or a verdict on anyone.
 */
export function verdictPatternText(
  patterns: RecruitingVerdictPatterns,
  redact: (value: string) => string = (value) => value,
): string | undefined {
  const role = scopeLine("This role", patterns.role);
  const all =
    JSON.stringify(patterns.allRoles) === JSON.stringify(patterns.role)
      ? undefined
      : scopeLine("All of this recruiter's roles", patterns.allRoles);
  if (!role && !all) return undefined;
  return redact(
    [
      "What the people the recruiter judged have in common, as counts of people from their saved profiles:",
      ...(role ? [role] : []),
      ...(all ? [all] : []),
    ].join("\n"),
  );
}
