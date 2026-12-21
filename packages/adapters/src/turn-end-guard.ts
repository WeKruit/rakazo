import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db"
import type { CandidateQualification } from "@rakazo/domain/search";
import { IsolationError } from "@rakazo/db"
import { RECRUITING_GRADES } from "@rakazo/domain/candidates"
import { readOriginalExaGrades, readRecruitingAssessments } from "@rakazo/domain/search"
import { readRecruitingCalibrationRound } from "@rakazo/domain/roles";
import { inGroupOrder } from "./recruiting/search/round-check.js";

type RoundPrisma = Pick<PrismaClient, "recruitingAssessment" | "$queryRaw"> & {
  recruitingCandidateOccurrence: Pick<PrismaClient["recruitingCandidateOccurrence"], "findMany">;
};
type RoundPerson = {
  name?: string | null;
  title?: string | null;
  company?: string | null;
  /** The first school on the saved profile, as Results shows it. */
  school?: string | null;
  location?: string | null;
  linkedinUrl?: string | null;
  resumeUrl?: string | null;
  grade?: string | null;
  score?: number | null;
  gradeSourceEffectId?: string;
  sourceUrls?: string[];
  findings?: {
    statement: string;
    status: string;
    providerStatus?: string;
    pendingReason?: string;
    sources?: { url: string; scope: "person" | "finding" }[];
    evidence: string;
    /** Set only when the judge chose the evidence from the person's saved profile passages. */
    judgeLevel?: string;
    sourceUrls: string[];
  }[];
  /** The search's own sentence on why it returned the person. */
  reason?: string | null;
  /** How the person's full profile was judged on each requirement of the role, when it was. */
  verdicts?: Array<{ statement: string; level: string; avoid?: boolean }>;
};

/** The first school name in a saved occurrence's profile facts. */
function firstSchool(facts: unknown): string | undefined {
  const education = (facts as { education?: unknown } | null)?.education;
  const first = Array.isArray(education)
    ? education.find(
        (entry): entry is { school_name: string } =>
          typeof entry?.school_name === "string" && !!entry.school_name.trim(),
      )
    : undefined;
  return first?.school_name.trim();
}

/** The saved people behind round keys, each with its search's reason and the judged verdicts. */
export async function recruitingRoundPeople(
  prisma: RoundPrisma,
  input: {
    threadId: string;
    spaceId: string;
    roleId: string;
    candidateKeys: readonly string[];
  },
) {
  const [occurrences, assessments, grades] = await Promise.all([
    prisma.recruitingCandidateOccurrence.findMany({
      where: {
        roleId: input.roleId,
        candidateKey: { in: [...input.candidateKeys] },
      },
      select: {
        candidateKey: true,
        name: true,
        title: true,
        company: true,
        location: true,
        reason: true,
        linkedinUrl: true,
        resumeUrl: true,
        evidenceUrls: true,
        profileFacts: true,
      },
      orderBy: [{ page: { observedAt: "desc" } }, { rowIndex: "asc" }],
    }),
    readRecruitingAssessments(prisma, input.roleId, input.candidateKeys),
    readOriginalExaGrades(prisma, input.roleId, input.candidateKeys),
  ]);
  const people = new Map<string, RoundPerson>();
  // Newest saved row first; the search's reason is the newest one a search gave.
  for (const { evidenceUrls, profileFacts, ...row } of occurrences) {
    const person = people.get(row.candidateKey);
    const school = firstSchool(profileFacts);
    const urls = Array.isArray(evidenceUrls)
      ? evidenceUrls.filter((url): url is string => typeof url === "string")
      : [];
    if (!person)
      people.set(row.candidateKey, {
        ...row,
        school,
        grade: grades.get(row.candidateKey)?.grade,
        score: grades.get(row.candidateKey)?.score,
        gradeSourceEffectId: grades.get(row.candidateKey)?.providerEffectId,
        reason: grades.get(row.candidateKey)?.reason,
        sourceUrls: urls,
      });
    else {
      person.name ||= row.name;
      person.title ||= row.title;
      person.company ||= row.company;
      person.school ||= school;
      person.location ||= row.location;

      person.resumeUrl ||= row.resumeUrl;
      person.linkedinUrl ||= row.linkedinUrl;
      person.sourceUrls = [...new Set([...(person.sourceUrls ?? []), ...urls])];
    }
  }
  for (const [key, assessment] of assessments) {
    const criteria = assessment.criteria as RoundPerson["verdicts"] | null;
    const person = people.get(key);
    if (!person) continue;
    if (assessment.sourceUrls) {
      if (criteria?.length) person.verdicts = criteria;
      person.findings = (assessment.criteria ?? []) as NonNullable<RoundPerson["findings"]>;
      person.sourceUrls = [...new Set([...(person.sourceUrls ?? []), ...assessment.sourceUrls])];
    }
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

const evidenceRank = {
  confirmed: 0,
  unchecked: 1,
  partial: 2,
  missing: 3,
} as const;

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
  prisma: Pick<PrismaClient, "recruitingAssessment" | "recruitingCandidate" | "$queryRaw">,
  input: {
    roleId: string;
    candidateKeys: readonly string[];
    groupOf?: Readonly<Record<string, string>>;
  },
): Promise<string[]> {
  const [assessments, graded] = await Promise.all([
    readRecruitingAssessments(prisma, input.roleId, input.candidateKeys),
    readOriginalExaGrades(prisma, input.roleId, input.candidateKeys),
  ]);

  const place = (key: string) => {
    const at = (RECRUITING_GRADES as readonly (string | null | undefined)[]).indexOf(
      graded.get(key)?.grade,
    );
    return at < 0 ? RECRUITING_GRADES.length : at;
  };
  const byGrade = [...input.candidateKeys].sort(
    (a, b) => place(a) - place(b) || (graded.get(b)?.score ?? -1) - (graded.get(a)?.score ?? -1),
  );
  return listOrder(byGrade, input.groupOf, (key) => {
    const assessment = assessments.get(key);
    return (assessment?.sourceUrls ? assessment.criteria : undefined) as Verdicts;
  });
}

/**
 * The ten of a recorded round as the chat lists them: name, title, company, location and the
 * profile passage the people search returned for each, read from this run's saved searches.
 */
type RoundListInput = {
  threadId: string;
  spaceId: string;
  roleId: string;
  candidateKeys: readonly string[];
  /** Verified findings for people in a published round, from the request progress snapshot. */
  qualifications?: ReadonlyMap<string, CandidateQualification>;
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
  /** Name, title, company, school and location only, so a long list fits one message. */
  brief?: boolean;
};

export async function recruitingRoundListText(prisma: RoundPrisma, input: RoundListInput) {
  return formatRoundList(await recruitingRoundPeople(prisma, input), input, false);
}

function formatRoundList(
  people: ReadonlyMap<string, RoundPerson>,
  input: RoundListInput,
  recordedOrder: boolean,
) {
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
  const keys = recordedOrder ? listed : listOrder(listed, input.groupOf, verdictsOf);
  function groupOf(key: string | undefined) {
    if (key === undefined) return undefined;
    const qualification = input.qualifications?.get(key);
    if (qualification?.state === "pending")
      return input.chinese ? "待核实" : "Pending verification";
    if (qualification?.state === "ineligible") return input.chinese ? "未达标" : "Does not qualify";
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
    const head = [
      name ? `**${name}**` : null,
      person?.title,
      person?.company,
      person?.school,
      person?.location,
    ]
      .filter(Boolean)
      .join(" · ");
    // A person whose full profile was judged is described by what that judgement leaves open, else
    // by the search's own reason for returning them.
    const verdicts = person?.verdicts;
    const qualification = input.qualifications?.get(key);
    // The source's own words on a requirement come first; the search's reason sentence is English
    // prose and stands in only on an English screen (round BP 12-12: "All four requirements are
    // documented." and "partly shown" under people in a Chinese chat).
    const finding = person?.findings?.find((item) => item.evidence);
    const quoted = finding && roundPassage(finding.evidence);
    const sourcePassage =
      recordedOrder && !input.brief
        ? quoted
          ? finding.judgeLevel
            ? `${finding.statement}: “${quoted}”`
            : // The search's own wording, not the profile's: attributed to it and never quoted
              // (liveAP 12-21: "The profile states her current employer is …" shown in quotes).
              input.chinese
              ? `${finding.statement}（搜索的判断）：${quoted}`
              : `${finding.statement} (the search's reading): ${quoted}`
          : input.chinese
            ? undefined
            : roundPassage(person?.reason)
        : undefined;
    // A person not yet verified is described by the verdicts, in the recruiter's language; the
    // qualification's reason is the server's English diagnostic for agents and the spreadsheet
    // (sample conversation 12-11: "The search reported insufficient evidence for …" in a Chinese
    // chat). The group heading above already says why they are listed apart.
    const detail =
      qualification && qualification.state !== "verified"
        ? verdicts
          ? roundVerdictLine(verdicts, !!input.chinese)
          : qualification.state === "ineligible"
            ? qualification.reason
            : undefined
        : input.brief
          ? undefined
          : verdicts
            ? roundVerdictLine(verdicts, !!input.chinese)
            : input.chinese
              ? undefined
              : roundPassage(person?.reason);
    const passage = [sourcePassage, detail]
      .filter((item, i, all) => item && all.indexOf(item) === i)
      .join(" · ");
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

/** A published chat and its spreadsheet share the sequence fixed in the round transaction. */
export async function recruitingRoundDelivery(
  prisma: RoundPrisma,
  input: RoundListInput & {
    roleTitle: string;
    round: number;
  },
) {
  const people = await recruitingRoundPeople(prisma, input);
  const text = formatRoundList(people, input, true);
  const header = [
    "Number",
    "Hiring role",
    "Round",
    "Name",
    "Current title",
    "Company",
    "Location",
    "LinkedIn",
    "Résumé",
    "Grade",
    "Match score",
    "Selection reason",
    "Evidence and sources",
    "Qualification",
    "Outstanding requirements",
  ];
  const rows = input.candidateKeys.map((key, index) => {
    const person = people.get(key);
    if (!person) throw new Error("No saved profile for a person in the published round.");
    const findings = person.findings ?? [];
    const qualification = input.qualifications?.get(key);
    const unresolved = findings
      .filter((f) => f.status !== "confirmed")
      .map((f) => f.pendingReason ?? f.statement);
    if (
      qualification &&
      qualification.state !== "verified" &&
      !unresolved.includes(qualification.reason)
    )
      unresolved.push(qualification.reason);
    const sources = [
      ...findings.map((f) =>
        [
          f.statement,
          f.providerStatus && `Search finding: ${f.providerStatus}`,
          `Evidence check: ${f.status}`,
          f.evidence,
          ...(f.sources?.map(
            (s) =>
              `${s.scope === "person" ? "Candidate-level source" : "Requirement-level source"}: ${s.url}`,
          ) ?? f.sourceUrls),
        ]
          .filter(Boolean)
          .join(" | "),
      ),
      ...(person.sourceUrls ?? []),
    ];
    return [
      String(index + 1),
      input.roleTitle,
      String(input.round),
      person.name,
      person.title,
      person.company,
      person.location,
      person.linkedinUrl ||
        (/^linkedin:(\/in\/[^\s/?#]+)\/?$/i.test(key)
          ? "https://www.linkedin.com" + key.slice(9)
          : "Not on file"),
      person.resumeUrl || "Not on file",
      person.grade ?? "No search grade recorded",
      person.score?.toString(),
      person.reason,
      sources.join("\n"),
      qualification?.state,
      unresolved.join("\n"),
    ];
  });
  const cell = (value: string | null | undefined) => {
    const text = value ?? "";
    const safe = /^\s*[=+@-]|^[\t\r]/.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  return {
    text,
    csv: "\uFEFF" + [header, ...rows].map((row) => row.map(cell).join(",")).join("\r\n") + "\r\n",
  };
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

/**
 * A published round's spreadsheet, built from the saved records when the recruiter downloads it
 * (12-09: building and storing a file on every list post held the posting path for nothing).
 */
export async function recruitingRoundCsv(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  input: { threadId: string; roundId: string },
): Promise<{ name: string; csv: string }> {
  const read = await readRecruitingCalibrationRound(prisma, actor as Actor, input);
  if (!read.roleId || !read.round) throw new IsolationError();
  const role = await prisma.recruitingRole.findFirstOrThrow({
    where: { id: read.roleId, userId: actor.userId, spaceId: actor.spaceId },
    select: { title: true },
  });
  const qualifications = new Map(
    read.round.candidates.flatMap((person) =>
      person.qualification ? [[person.candidateKey, person.qualification] as const] : [],
    ),
  );
  const delivery = await recruitingRoundDelivery(prisma, {
    roleTitle: role.title,
    round: read.round.round,
    chinese: false,
    qualifications,
    threadId: input.threadId,
    spaceId: actor.spaceId,
    roleId: read.roleId,
    candidateKeys: read.round.candidates.map((person) => person.candidateKey),
  });
  return { name: `candidates-round-${read.round.round}.csv`, csv: delivery.csv };
}
