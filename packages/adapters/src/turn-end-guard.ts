import type { PrismaClient } from "@rakazo/db";
import { readRecruitingAssessments } from "@rakazo/db";
import { PEOPLE_MATCH_TIERS } from "./recruiting-research.js";
import { inGroupOrder } from "./recruiting-round-check.js";

type RoundPrisma = Pick<PrismaClient, "recruitingAssessment"> & {
  recruitingCandidateOccurrence: Pick<PrismaClient["recruitingCandidateOccurrence"], "findMany">;
};
type RoundPerson = {
  name?: string | null;
  title?: string | null;
  company?: string | null;
  location?: string | null;
  /** The search's own sentence on why it returned the person. */
  reason?: string | null;
  /** How the person's full profile was judged on each requirement of the role, when it was. */
  verdicts?: Array<{ statement: string; level: string; avoid?: boolean }>;
};

/** The saved people behind round keys, each with its search's reason and the judged verdicts. */
export async function recruitingRoundPeople(
  prisma: RoundPrisma,
  input: { threadId: string; spaceId: string; roleId: string; candidateKeys: readonly string[] },
) {
  const [occurrences, assessments] = await Promise.all([
    prisma.recruitingCandidateOccurrence.findMany({
      where: { roleId: input.roleId, candidateKey: { in: [...input.candidateKeys] } },
      select: {
        candidateKey: true,
        name: true,
        title: true,
        company: true,
        location: true,
        reason: true,
      },
      orderBy: [{ page: { observedAt: "desc" } }, { rowIndex: "asc" }],
    }),
    readRecruitingAssessments(prisma, input.roleId, input.candidateKeys),
  ]);
  const people = new Map<string, RoundPerson>();
  const judged = new Map<string, RoundPerson["verdicts"]>();
  // Newest saved row first; the search's reason is the newest one a search gave.
  for (const { reason, ...row } of occurrences) {
    const person = people.get(row.candidateKey);
    if (!person) people.set(row.candidateKey, { ...row, reason });
    else if (!person.reason && reason) person.reason = reason;
  }
  for (const [key, assessment] of assessments) {
    const criteria = assessment.criteria as RoundPerson["verdicts"] | null;
    if (criteria?.length) judged.set(key, criteria);
  }
  for (const [key, verdicts] of judged) {
    const person = people.get(key);
    if (person) people.set(key, { ...person, verdicts });
  }
  return people;
}

/**
 * One line under a listed person whose full profile was judged: the requirements of the role it
 * only partly shows, does not state or contradicts; nothing when it leaves none open. A tally of
 * requirements met used to open the line ("Meets 1 of 4 requirements"): it read as a second grade
 * beside the search's own and did not follow it, and recruiters turned people down on it (11-27).
 */
export function roundVerdictLine(
  verdicts: NonNullable<RoundPerson["verdicts"]>,
  chinese: boolean,
): string | undefined {
  const at = (...levels: string[]) =>
    verdicts
      .filter((item) => !item.avoid && levels.includes(item.level))
      .map((item) => item.statement);
  const parts = chinese
    ? ([
        ["部分符合：", at("partial", "medium", "weak")],
        ["资料未写：", at("silent")],
        ["尚未核查：", at("not_checked")],
        ["不符合：", at("opposite")],
      ] as const)
    : ([
        ["partly: ", at("partial", "medium", "weak")],
        ["not stated: ", at("silent")],
        ["not checked: ", at("not_checked")],
        ["does not meet: ", at("opposite")],
      ] as const);
  const open = parts.flatMap(([label, items]) =>
    items.length ? [`${label}${items.join(chinese ? "、" : ", ")}`] : [],
  );
  return open.length ? open.join(chinese ? "；" : "; ") : undefined;
}

type Verdicts = RoundPerson["verdicts"];

const evidenceRank = { confirmed: 0, unchecked: 1, partial: 2, missing: 3 } as const;

/** Display the search judge's existing requirement verdicts. An unchecked round keeps its order. */
function evidenceOrder(verdicts: Verdicts): number {
  const required = verdicts?.filter((item) => !item.avoid);
  if (!required?.length) return evidenceRank.unchecked;
  if (required.some((item) => item.level === "silent" || item.level === "opposite"))
    return evidenceRank.missing;
  if (required.some((item) => ["partial", "medium", "weak"].includes(item.level)))
    return evidenceRank.partial;
  return required.every((item) => item.level === "strong")
    ? evidenceRank.confirmed
    : evidenceRank.unchecked;
}

function listOrder(
  keys: readonly string[],
  groupOf: Readonly<Record<string, string>> | undefined,
  verdictsOf: (key: string) => Verdicts,
): string[] {
  return inGroupOrder(keys, groupOf)
    .map((key) => ({ key, order: evidenceOrder(verdictsOf(key)) }))
    .sort((a, b) => a.order - b.order)
    .map(({ key }) => key);
}

/**
 * A round's keys in the order it is recorded and listed, so a number names one person in both:
 * by the search's grade (P2; a person without one after the graded), then as `listOrder` puts
 * them. Nobody is dropped: a lower grade only lists later.
 */
export async function roundOrder(
  prisma: Pick<PrismaClient, "recruitingAssessment" | "recruitingCandidate">,
  input: {
    roleId: string;
    candidateKeys: readonly string[];
    groupOf?: Readonly<Record<string, string>>;
  },
): Promise<string[]> {
  const [assessments, graded] = await Promise.all([
    readRecruitingAssessments(prisma, input.roleId, input.candidateKeys),
    prisma.recruitingCandidate.findMany({
      where: { roleId: input.roleId, candidateKey: { in: [...input.candidateKeys] } },
      select: { candidateKey: true, grade: true },
    }),
  ]);
  const gradeOf = new Map(graded.map((row) => [row.candidateKey, row.grade]));
  const place = (key: string) => {
    const at = (PEOPLE_MATCH_TIERS as readonly (string | null | undefined)[]).indexOf(
      gradeOf.get(key),
    );
    return at < 0 ? PEOPLE_MATCH_TIERS.length : at;
  };
  const byGrade = [...input.candidateKeys].sort((a, b) => place(a) - place(b));
  return listOrder(byGrade, input.groupOf, (key) => assessments.get(key)?.criteria as Verdicts);
}

/**
 * The ten of a recorded round as the chat lists them: name, title, company, location and the
 * profile passage the people search returned for each, read from this run's saved searches.
 */
export async function recruitingRoundListText(
  prisma: RoundPrisma,
  input: {
    threadId: string;
    spaceId: string;
    roleId: string;
    candidateKeys: readonly string[];
    /** Leave out keys that name no saved person (a list still being written). */
    knownOnly?: boolean;
    /** The last key may be cut mid-word: leave it out while it is the start of another person's. */
    lastMayBeCut?: boolean;
    /** Per person, the heading of the group the agent put them in; printed where it changes. */
    groupOf?: Readonly<Record<string, string>>;
    /** The first line, when the list is not a round (a role's people listed elsewhere). */
    heading?: string;
    /** Number of the first line, for a later page of a longer list. */
    firstNumber?: number;
    /** The recruiter writes Chinese: the server's own words follow. */
    chinese?: boolean;
    /** Name, title, company and location only, so a long list fits one message. */
    brief?: boolean;
  },
) {
  const people = await recruitingRoundPeople(prisma, input);
  const last = input.candidateKeys.length - 1;
  const cut = (key: string, index: number) =>
    !!input.lastMayBeCut &&
    index === last &&
    [...people.keys()].some((other) => other !== key && other.startsWith(key));
  const listed = input.knownOnly
    ? input.candidateKeys.filter((key, index) => people.has(key) && !cut(key, index))
    : input.candidateKeys;
  if (input.knownOnly && !listed.length) return "";
  // A group's people stand together under its one heading, groups in the order they first appear
  // (gate 11-26: a heading printed twice when its people were not next to each other); people
  // whose profile does not show a must-have come last under the server's own heading (P16).
  const verdictsOf = (key: string) => people.get(key)?.verdicts;
  const keys = listOrder(listed, input.groupOf, verdictsOf);
  function groupOf(key: string | undefined) {
    if (key === undefined) return undefined;
    const verdicts = verdictsOf(key);
    const order = evidenceOrder(verdicts);
    if (order === evidenceRank.missing)
      return input.chinese ? "资料未显示必备条件" : "Profile does not show a must-have";
    if (order === evidenceRank.partial)
      return input.chinese ? "必备条件仅有部分证据" : "Partial evidence for a must-have";
    if (verdicts?.some((item) => !item.avoid && item.level === "not_checked"))
      return input.chinese ? "部分条件尚未核查" : "Some requirements have not been checked";
    return input.groupOf?.[key]?.trim();
  }
  const lines = keys.map((key, index) => {
    const person = people.get(key);
    // The saved key is the profile link, so the name opens the person's LinkedIn profile.
    const slug = /^linkedin:(\/in\/[^\s/?#]+)\/?$/i.exec(key)?.[1];
    const name =
      person?.name && slug ? `[${person.name}](https://www.linkedin.com${slug})` : person?.name;
    const head = [name ? `**${name}**` : null, person?.title, person?.company, person?.location]
      .filter(Boolean)
      .join(" · ");
    // A person whose full profile was judged is described by what that judgement leaves open, else
    // by the search's own reason for returning them.
    const verdicts = person?.verdicts;
    const passage = input.brief
      ? undefined
      : verdicts
        ? roundVerdictLine(verdicts, !!input.chinese)
        : roundPassage(person?.reason);
    // The agent's own grouping of the people, in its words, and the server's mark (P16).
    const group = groupOf(key);
    const previous = index ? groupOf(keys[index - 1]) : undefined;
    const groupLine = group && group !== previous ? `${index ? "\n" : ""}${group}\n` : "";
    return `${groupLine}${(input.firstNumber ?? 1) + index}. ${head}${passage ? `\n   > ${passage}` : ""}`;
  });
  const heading =
    input.heading ??
    (input.chinese
      ? `本轮 ${lines.length} 人：`
      : `${lines.length} ${lines.length === 1 ? "person" : "people"} this round:`);
  return `${heading}\n\n${lines.join("\n")}`;
}

// One line a recruiter reads at a glance; the whole profile and assessment are in Results.
const PASSAGE_MAX = 120;

/**
 * A profile passage as the recruiter reads it: without the search's field scaffolding
 * ("Department: … • Level: …", "(US)", "...") and, when long, cut at a word, never mid-word.
 */
export function roundPassage(snippet: string | null | undefined): string | undefined {
  const text = (snippet ?? "")
    .replace(
      /(?:Department|Level|Seniority|Function):\s*[^•\n]*?(?=\s*(?:•|$|\n|Department:|Level:|Seniority:|Function:))/gi,
      " ",
    )
    .replace(/\s*•\s*/g, " ")
    .replace(/\s*\((?:US|USA)\)/g, "")
    .replace(/\s*\.{3,}\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  if (text.length <= PASSAGE_MAX) return text;
  const cut = text.slice(0, PASSAGE_MAX);
  const space = cut.lastIndexOf(" ");
  return `${(space > PASSAGE_MAX * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, "")}…`;
}
