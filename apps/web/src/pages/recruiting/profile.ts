import type {
  RecruitingCandidateReport,
  RecruitingRoleCandidate,
  RecruitingRoleRevision,
  RecruitingSavedProfile,
} from "@rakazo/contracts";
import { RecruitingProfileSection, recruitingCandidateSourceText } from "@rakazo/contracts";
import { isVendorUrl } from "@rakazo/core";
import type { TimelineEntry } from "./profileTimelineModel";
import { storedExperienceTimeline, structuredProfileTimeline } from "./profileTimelineModel";
import { quickOutput } from "./quickOutput";
import type { RoleCandidateFit } from "./roleCandidates";
import { roleCandidateFit } from "./roleCandidates";

type Field = RecruitingCandidateReport["fields"][number] & {
  timelineEntries?: readonly TimelineEntry[];
  sourceText?: string;
};

export type ProfileCriterionRevision = Pick<RecruitingRoleRevision, "id" | "criteria">;
export type ProfileCriterionContext = {
  /** The revision recorded with this candidate's source, never the current revision by default. */
  roleRevisionId: string | null | undefined;
  revision: ProfileCriterionRevision | null | undefined;
};

const FIT_LABELS = new Set([
  "Match score",
  "Score",
  "Updated rank",
  "Overall rank",
  "Rank",
  "Original pool rank",
  "Batch rank",
  "Match tier",
  "Grade",
]);
const SUMMARY_LABELS = ["Fit reasons", "Recommendation", "Match judgment"];
const SCOPE_LABELS = new Set(["Ranking scope", "Rank scope"]);
const ASSESSMENT = /^(?:requirements?|criteria) (?:assessment|evaluation|check)s?$/i;
const RESUME_URL = /^(?:resume|cv) (?:url|link)$/i;
const EMAIL = /^(?:(?:work|professional|business|personal) )?emails?(?: address(?:es)?)?$/i;
const PHONE = /^(?:(?:work|business|mobile) )?(?:phone|mobile)(?: numbers?| phone)?$/i;
const CONTACT_STATUS =
  /^(?:email (?:status|verification(?: status)?)|contact status|verification status)$/i;
const EXPERIENCE = /experience|employment|work history|career|tenure|^employer descriptions?$/i;
const EDUCATION = /educat|school|degree|universit|college/i;
// A concern mentioning skills is research text, not a declared list of skills.
const SKILLS =
  /^(?:(?:technical|core|key|top|primary|professional)\s+)?skills?(?:\s+(?:list|summary))?$/i;
const PHOTO = /^(?:profile (?:image|photo|picture)|photo|avatar)(?: url)?$/i;
const COMPANY_URL = /^current company (?:url|website)$/i;
const COMPANY_INDUSTRY = /^current company industry$/i;
const COMPANY_SIZE = /^current company (?:size|employees|headcount)$/i;
/** A criterion column name or display label reduced to the letters both share. */
function criterionKey(name: string) {
  return name
    .trim()
    .replace(/^(?:rule_[a-z]+\d+|round\d+)_/i, "")
    .replace(/^rule_/i, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/** The lead clause of a provider fact ("Logistics (LinkedIn label). Blurb…" → "Logistics"). */
export function shortFact(value: string | null | undefined) {
  const lead = value
    ?.split(/\s*[(（;；]|\.\s/)[0]
    ?.trim()
    .replace(/[.,，。]$/, "");
  if (!lead) return null;
  return lead.length > 40 ? `${lead.slice(0, 39)}…` : lead;
}

/** An https link with no credentials, as written; anything else is not used as an image or site. */
function httpsUrl(value: string | null | undefined) {
  try {
    const url = new URL(value?.trim() ?? "");
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

// Provider bookkeeping a recruiter never needs: where an asset came from, raw cache records,
// sampling flags.
const INTERNAL_FIELD = /\b(?:logo|provider|cached?|source url|sample)\b/i;
// A bracketed note on where the provider kept a quote ("[retained quote from … record]").
const PROVENANCE_NOTE =
  /\s*\[[^\]\n]*\b(?:provider|record|retained|cached?|profile record)\b[^\]\n]*\]/gi;
const LANGUAGE_SUFFIX = /[\s_]+(?:zh|cn|en)$/i;

/**
 * A report field as a recruiter reads it: provider names and links removed, a column name
 * ("review_rationale_zh") shown as words, and provider bookkeeping dropped.
 */
function recruiterField(field: Field): Field[] {
  const label = field.label.trim().replace(LANGUAGE_SUFFIX, "").replace(/_+/g, " ");
  if (field.providerStatus === undefined && INTERNAL_FIELD.test(label)) return [];
  if (/\bprovider record\b/i.test(`${field.value ?? ""} ${field.evidence ?? ""}`)) return [];
  // A bare true/false is a provider flag, not a finding.
  if (field.providerStatus === undefined && /^(?:true|false)$/i.test(field.value?.trim() ?? ""))
    return [];
  const text = (value: string | undefined) =>
    value ? value.replace(PROVENANCE_NOTE, "").trim() : value;
  return [
    {
      ...field,
      label: label ? label[0]!.toUpperCase() + label.slice(1) : field.label,
      value: field.value ? (text(field.value) ?? null) : field.value,
      ...(field.evidence ? { evidence: text(field.evidence) } : {}),
      ...(field.reasoning ? { reasoning: text(field.reasoning) } : {}),
      sourceUrls: field.sourceUrls.filter((url) => !isVendorUrl(url)),
    },
  ];
}

/**
 * The search's report fields sorted into the sections a recruiter reads, as returned and never
 * re-judged. Fields that fit no named section stay together as research findings.
 */
export function candidateSections(
  fields: readonly Field[] | undefined,
  criterionContext?: ProfileCriterionContext,
) {
  const all = (fields ?? [])
    .flatMap(recruiterField)
    .filter(
      (field) =>
        field.value?.trim() ||
        field.evidence?.trim() ||
        field.reasoning?.trim() ||
        field.structuredValue !== undefined ||
        field.providerStatus,
    );
  const take = (test: (field: Field) => boolean) => all.filter(test);
  const contact = (pattern: RegExp) =>
    take((field) => field.structuredValue === undefined && pattern.test(field.label.trim()));
  const criteria = take((field) => field.providerStatus !== undefined);
  const summary = SUMMARY_LABELS.map((label) =>
    all.find((field) => field.structuredValue === undefined && field.label === label),
  ).find(Boolean);
  const assessment = take((field) => ASSESSMENT.test(field.label.trim()) && Boolean(field.value));
  const assessed = assessment.map((field) => {
    const value = field.structuredValue;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      if (value.assessmentChecked === false) {
        return {
          rows: [
            {
              key: "unchecked",
              label: null,
              status: "not_checked" as const,
              text: field.value ?? "",
              sourceUrls: field.sourceUrls,
            },
          ],
          sourceUrls: [],
        };
      }
      if (Array.isArray(value.requirementChecks)) {
        const rows: RequirementRow[] = [];
        for (const [i, check] of value.requirementChecks.entries()) {
          if (
            !check ||
            typeof check !== "object" ||
            Array.isArray(check) ||
            typeof check.label !== "string" ||
            typeof check.level !== "string"
          )
            continue;
          const language = check.languageCheck;
          rows.push({
            key: `row:${i}`,
            label: check.label,
            status: SAVED_LEVELS.get(check.level) ?? "unknown",
            text: typeof check.evidence === "string" ? check.evidence : "",
            ...(typeof check.pendingReason === "string"
              ? { pendingReason: check.pendingReason }
              : {}),
            ...(language &&
            typeof language === "object" &&
            !Array.isArray(language) &&
            typeof language.evidence === "string"
              ? { languageEvidence: language.evidence }
              : {}),
            sources: Array.isArray(check.sources)
              ? check.sources.flatMap((s) =>
                  s &&
                  typeof s === "object" &&
                  !Array.isArray(s) &&
                  typeof s.url === "string" &&
                  (s.scope === "person" || s.scope === "finding")
                    ? [{ url: s.url, scope: s.scope }]
                    : [],
                )
              : undefined,
            sourceUrls: Array.isArray(check.sourceUrls)
              ? check.sourceUrls.filter((url): url is string => typeof url === "string")
              : [],
          });
        }
        if (rows.length) return { rows, sourceUrls: [...field.sourceUrls] };
      }
    }
    const result = requirementRows(fieldText(field), criterionContext);
    const quotes =
      value && typeof value === "object" && !Array.isArray(value) ? value.requirementQuotes : null;
    if (!Array.isArray(quotes) || quotes.length !== result.rows.length) return result;
    for (const [i, row] of result.rows.entries()) {
      const quote = quotes[i];
      if (
        quote &&
        typeof quote === "object" &&
        !Array.isArray(quote) &&
        quote.label === row.label &&
        typeof quote.evidence === "string"
      )
        row.text = quote.evidence;
    }
    return result;
  });
  const scope = all.find(
    (field) => field.structuredValue === undefined && SCOPE_LABELS.has(field.label.trim()),
  );
  const resumeUrl = contact(RESUME_URL).find((field) => /^https?:\/\//i.test(field.value ?? ""));
  const resumeFields = contact(/^(?:resume|cv) (?:url|link|status)$/i);
  const experience = take((field) => !field.providerStatus && EXPERIENCE.test(field.label));
  const education = take((field) => !field.providerStatus && EDUCATION.test(field.label));
  const skillFields = take(
    (field) =>
      field.structuredValue === undefined && !field.providerStatus && SKILLS.test(field.label),
  );
  const skills = new Map<string, string>();
  for (const field of skillFields) {
    for (const part of (field.value ?? "").split(/[,;•\n]+/)) {
      const skill = part.trim();
      const key = skill.normalize("NFKC").toLowerCase();
      if (skill && !skills.has(key)) skills.set(key, skill);
    }
  }
  const emails = contact(EMAIL);
  const phones = contact(PHONE);
  const contactStatus = contact(CONTACT_STATUS);
  const photo = contact(PHOTO);
  const companyUrl = contact(COMPANY_URL);
  const companyIndustry = contact(COMPANY_INDUSTRY);
  const companySize = contact(COMPANY_SIZE);
  const short = quickOutput(all);
  const keyedBriefs = new Map(
    short.briefs.flatMap((item) =>
      item.key ? [[criterionKey(item.key), item.brief] as const] : [],
    ),
  );
  const orderedBriefs = short.briefs.filter((item) => !item.key);
  const briefFor = (field: Field, index: number) =>
    keyedBriefs.get(criterionKey(field.label)) ??
    (orderedBriefs.length === criteria.length
      ? orderedBriefs.find((item) => item.index === index)?.brief
      : undefined);
  const placed = new Set<Field>([
    ...short.placed,
    ...photo,
    ...companyUrl,
    ...companyIndustry,
    ...companySize,
    ...criteria,
    ...assessment,
    ...(scope ? [scope] : []),
    ...(resumeUrl ? resumeFields : []),
    ...experience,
    ...education,
    ...skillFields,
    ...emails,
    ...phones,
    ...contactStatus,
    ...all.filter((field) => field.structuredValue === undefined && FIT_LABELS.has(field.label)),
  ]);
  const criterionRows = criteria.map((field, index) => ({
    ...criterionRow(field, criterionContext, briefFor(field, index)),
    key: `criterion:${index}:${field.label}`,
  }));
  const assessmentRows = assessed.map((item, index) =>
    item.rows.map((row) => ({
      ...row,
      key: `assessment:${index}:${row.key}`,
    })),
  );
  const requirements = [...criterionRows, ...assessmentRows.flat()];
  const skillEvidence: SkillEvidenceSource[] = [
    ...criterionRows.map((row) => ({
      ...row,
      label: row.label ?? "",
      kind: "assessment" as const,
    })),
    ...assessmentRows.flatMap((rows, index) =>
      rows.map((row) => ({
        ...row,
        label: row.label ?? (row.criterionId ? "" : assessment[index]!.label),
        sourceUrls: [
          ...new Set([...assessed[index]!.sourceUrls, ...assessment[index]!.sourceUrls]),
        ],
        kind: "assessment" as const,
      })),
    ),
    ...all
      .filter(
        (field) =>
          !criteria.includes(field) &&
          !assessment.includes(field) &&
          !FIT_LABELS.has(field.label) &&
          !SCOPE_LABELS.has(field.label) &&
          !emails.includes(field) &&
          !phones.includes(field) &&
          !contactStatus.includes(field) &&
          !resumeFields.includes(field),
      )
      .flatMap((field, index): SkillEvidenceSource[] => {
        const kind = experience.includes(field)
          ? "experience"
          : education.includes(field)
            ? "education"
            : null;
        const entries =
          field.timelineEntries ??
          (kind && field.structuredValue !== undefined
            ? structuredProfileTimeline(
                field.structuredValue,
                kind,
                new Date(),
                field.sourceUrlsById,
              )
            : []);
        return [
          ...entries.map(
            (entry, entryIndex): SkillEvidenceSource => ({
              key: `field:${index}:entry:${entryIndex}`,
              label: [field.label, entry.primary, entry.secondary].filter(Boolean).join(" · "),
              text: entry.structured
                ? [entry.primary, entry.secondary, entry.dateLabel, entry.detail, entry.description]
                    .filter(Boolean)
                    .join("\n")
                : entry.text,
              sourceUrls: [...new Set([...field.sourceUrls, ...(entry.sourceUrls ?? [])])],
              kind: "profile",
            }),
          ),
          {
            key: `field:${index}`,
            label: field.label,
            text: entries.length
              ? [field.evidence, field.reasoning].filter(Boolean).join("\n")
              : fieldText(field),
            sourceUrls: field.sourceUrls,
            kind: skillFields.includes(field) ? ("listed" as const) : ("profile" as const),
          },
        ].filter((source) => source.text.trim());
      }),
  ];
  return {
    fit: roleCandidateFit(all) as RoleCandidateFit | null,
    summary: summary ? fieldText(summary) || null : null,
    criteria,
    requirements,
    skillEvidence,
    quick: short.quick,
    requirementSources: [
      ...new Set(
        assessment.flatMap((field, index) => [...assessed[index]!.sourceUrls, ...field.sourceUrls]),
      ),
    ],
    scope: scope?.value?.trim() || null,
    resumeUrl: resumeUrl?.value?.trim() ?? null,
    experience,
    education,
    skills: [...skills.values()],
    email: emails[0]?.value?.trim() ?? null,
    phone: phones[0]?.value?.trim() ?? null,
    contactStatus: contactStatus[0]?.value?.trim() ?? null,
    photoUrl: photo.map((field) => httpsUrl(field.value)?.href).find(Boolean) ?? null,
    company: {
      host:
        companyUrl
          .map((field) =>
            httpsUrl(/^www\./i.test(field.value ?? "") ? `https://${field.value}` : field.value),
          )
          .find((url) => url && !/(^|\.)linkedin\.com$/.test(url.hostname))
          ?.hostname.toLowerCase() ?? null,
      industry: companyIndustry[0]?.value?.trim() || null,
      size: companySize[0]?.value?.trim() || null,
    },
    findings: all.filter((field) => !placed.has(field) && field !== summary),
  };
}

export type RequirementStatus = "match" | "gap" | "partial" | "unknown" | "not_checked";

/** Saved source context, not evidence of qualification inferred from a skill mention. */
export type SkillEvidenceSource = {
  key: string;
  label: string;
  criterionId?: string;
  text: string;
  sourceUrls: readonly string[];
  kind: "listed" | "profile" | "assessment";
  status?: RequirementStatus;
};

/** One requirement line of the search's own assessment, its words kept verbatim. */
export type RequirementRow = {
  priority?: "hard" | "preferred";
  key: string;
  /** Supplied criterion name or exact matching definition; never an inferred technical name. */
  label: string | null;
  /** Original source reference kept separately from the readable definition. */
  criterionId?: string;
  status: RequirementStatus;
  /** The search's own short name and verdict for this criterion, when it returned them. */
  brief?: { name: string | null; verdict: string | null };
  text: string;
  pendingReason?: string;
  languageEvidence?: string;
  sources?: readonly { url: string; scope: "person" | "finding" }[];
  sourceUrls: readonly string[];
};

const SAVED_LEVELS = new Map<string, RequirementStatus>([
  ["strong", "match"],
  ["partial", "partial"],
  ["medium", "partial"],
  ["weak", "partial"],
  ["opposite", "gap"],
  ["silent", "unknown"],
  ["not_checked", "not_checked"],
]);

// Earlier report exports serialized their status as a localized column before the dash.
const UNCHECKED_COLUMN = new Set(["not checked", "未核查", "未检查"]);
const STATUS_WORDS: [RegExp, RequirementStatus][] = [
  [
    /^(?:unclear|unknown|uncertain|unverified|not assessed|no evidence|not enough evidence|未知|不确定|未评估|无证据)$/i,
    "unknown",
  ],
  [
    /^(?:partial(?:ly)?(?: (?:met|match|fact))?|potential(?: match)?|weak|mixed|部分符合|部分)$/i,
    "partial",
  ],
  [/^(?:fact|match|met|good match|strong|yes|pass|符合|满足|事实)$/i, "match"],
  [/^(?:gap|miss|not met|no match|not a match|no|fail|missing|不符合|缺口|差距|缺失)$/i, "gap"],
];
const VERDICT_LINE = /^([^-–—:：]{1,24}?)\s*[-–—]\s*(\S.*)$/;
const CITATION = /\[\s*sources?\b[^\]]*\]/gi;
const LINK = /https?:\/\/[^\s,;\]]+/g;

function statusOf(word: string): RequirementStatus | null {
  const clean = word.trim();
  if (UNCHECKED_COLUMN.has(clean.toLowerCase())) return "not_checked";
  return STATUS_WORDS.find(([pattern]) => pattern.test(clean))?.[1] ?? null;
}

function criterionName(reference: string, context?: ProfileCriterionContext) {
  const criterion =
    context?.roleRevisionId && context.revision?.id === context.roleRevisionId
      ? context.revision.criteria.find((item) => item.id === reference)
      : undefined;
  if (criterion) {
    // A composite has no single name. Keep it unresolved rather than dropping its operators
    // or promoting one child statement to the whole criterion.
    return {
      label: criterion.expression.kind === "atom" ? criterion.expression.statement : null,
      criterionId: reference,
      priority: criterion.priority,
    };
  }
  return /^R\d+$/i.test(reference) ? { label: null, criterionId: reference } : { label: reference };
}

function criterionRow(
  field: Field,
  context?: ProfileCriterionContext,
  brief?: { name: string | null; verdict: string | null },
): RequirementRow {
  return {
    key: `criterion:${field.label}`,
    ...criterionName(field.label, context),
    ...(brief ? { brief } : {}),
    status:
      field.providerStatus === "match"
        ? "match"
        : field.providerStatus === "miss"
          ? "gap"
          : "unknown",
    text: fieldText(field, false),
    sourceUrls: field.sourceUrls,
  };
}

function fieldText(field: Field, includeValue = true) {
  return [
    ...new Set(
      [...(includeValue ? [field.value] : []), field.evidence, field.reasoning].filter(
        (part): part is string => Boolean(part?.trim()),
      ),
    ),
  ].join("\n\n");
}

/**
 * Splits the search's "R1: Fact - … R2: Gap - … [Sources read …]" assessment into one row per
 * requirement, keeping its status word's meaning and its evidence as written. Text it cannot
 * split stays one row with an unknown status. Cited source links are returned once.
 */
export function requirementRows(
  value: string,
  context?: ProfileCriterionContext,
): {
  rows: RequirementRow[];
  sourceUrls: string[];
} {
  const cited: string[] = [];
  const body = value
    .replace(CITATION, (block: string) => {
      cited.push(...(block.match(LINK) ?? []));
      return "";
    })
    .trim();
  const sourceUrls = [...new Set(cited.map((url) => url.replace(/[.)]+$/, "")))];
  const parts = body
    ? body.split(/(?:^|\s|[;；])(?=R\d+\s*[:：])/).filter((part) => part.trim())
    : [];
  // The requirement check writes one line per requirement, "Verdict - the requirement as the
  // recruiter said it", with no reference number: the requirement itself is the row's name.
  const lines = body.split("\n").map((line) => VERDICT_LINE.exec(line.trim()));
  if (body && lines.every((line) => line && statusOf(line[1]!)))
    return {
      rows: lines.map((line, index) => ({
        key: `row:${index}`,
        label: line![2]!.trim(),
        status: statusOf(line![1]!)!,
        text: "",
        sourceUrls: [],
      })),
      sourceUrls,
    };
  const rows = parts.map((part, index): RequirementRow => {
    const match = /^(R\d+)\s*[:：]\s*(.*)$/s.exec(part.trim());
    const rest = (match?.[2] ?? part).trim();
    const status = /^([^-–—:：]{1,24}?)\s*[-–—:：]\s*(.*)$/s.exec(rest);
    const parsed = status ? statusOf(status[1]!) : null;
    return {
      key: match?.[1] ?? `row:${index}`,
      ...(match ? criterionName(match[1]!, context) : { label: null }),
      status: parsed ?? "unknown",
      text: (parsed ? status![2]! : rest).trim().replace(/[;；]$/, ""),
      sourceUrls: [],
    };
  });
  return { rows, sourceUrls };
}

/** Up to two initials for an avatar without a photo. */
export function initials(name: string) {
  return name
    .split(/\s+/u)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => Array.from(part)[0]!.toUpperCase())
    .join("");
}

/** The profile handle of a LinkedIn URL, e.g. "ada-lovelace". */
export function linkedinHandle(url: string | null | undefined) {
  if (!url) return null;
  try {
    return (
      decodeURIComponent(new URL(url).pathname)
        .replace(/\/+$/, "")
        .split("/")
        .filter(Boolean)
        .at(-1) ?? null
    );
  } catch {
    return null;
  }
}

/** A short readable label for an evidence link instead of the raw URL. */
export function sourceLabel(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/** Present stored profile facts in the existing sections, without deriving qualifications. */
export function storedProfileFields(
  profile: NonNullable<RecruitingRoleCandidate["crm"]>["profile"],
): Field[] {
  if (!profile) return [];
  const experience = storedExperienceTimeline(profile.history, new Date());
  return [
    ...(experience.length
      ? [
          {
            label: "Experience",
            value: experience
              .map((entry) =>
                entry.structured
                  ? [entry.primary, entry.secondary, entry.dateLabel].filter(Boolean).join(" · ")
                  : entry.text,
              )
              .join("\n"),
            sourceText: recruitingCandidateSourceText(profile.history),
            timelineEntries: experience,
            sourceUrls: [],
          },
        ]
      : []),
    ...(profile.summary.trim()
      ? [{ label: "Summary", value: profile.summary, sourceUrls: [] }]
      : []),
    ...(profile.skills.length
      ? [{ label: "Skills", value: profile.skills.join(", "), sourceUrls: [] }]
      : []),
  ];
}

/**
 * A saved full profile as report fields, placed before the research report so its dated
 * history, photo and current employer facts lead; the report's own words stay available.
 */
export function savedProfileFields(profile: RecruitingSavedProfile | null | undefined): Field[] {
  if (!profile) return [];
  const field = (label: string, value: string | null | undefined): Field[] =>
    value?.trim() ? [{ label, value, sourceUrls: [] }] : [];
  const current =
    profile.experience.find((job) => job.is_current === true) ??
    profile.experience.find((job) => !job.end_date);
  const summarize = (parts: readonly (string | null)[]) => parts.filter(Boolean).join(" · ");
  return [
    ...field("Profile image url", profile.profileImageUrl),
    ...field("Email", profile.email),
    ...field("Summary", profile.summary),
    ...field("Skills", profile.skills?.join(", ")),
    ...(profile.profileEvidence ?? []).map(({ section, value, sourceUrls }) => ({
      label: section[0]!.toUpperCase() + section.slice(1), value, sourceUrls,
    })),
    ...field("Current company url", current?.company_url),
    ...field("Current company industry", current?.company_industry),
    ...field("Current company size", current?.company_size),
    ...(profile.experience.length
      ? [
          {
            label: "Experience",
            value: profile.experience
              .map((job) => summarize([job.title, job.company_name, job.start_date, job.end_date]))
              .join("\n"),
            structuredValue: profile.experience,
            sourceUrls: [],
          },
        ]
      : []),
    ...(profile.education.length
      ? [
          {
            label: "Education",
            value: profile.education
              .map((school) => summarize([school.school_name, school.degree, school.field_of_study, school.end_date]))
              .join("\n"),
            structuredValue: profile.education,
            sourceUrls: profile.educationSourceUrls ?? [],
          },
        ]
      : []),
  ];
}

/** Saved scalar fields take precedence. Histories and skills retain the evidence from every source. */
export function withSavedProfile(
  profile: RecruitingSavedProfile | null | undefined,
  fields: readonly Field[],
): Field[] {
  const saved = savedProfileFields(profile);
  const collectionLabels = new Set(["experience", "education", ...RecruitingProfileSection.options]);
  const scalarLabels = new Set(saved
    .map(({ label }) => label.toLowerCase())
    .filter((label) => !collectionLabels.has(label.toLowerCase())));
  const merged: Field[] = [];
  const statements = new Map<string, number>();
  for (const field of [...saved, ...fields.filter((field) =>
    field.providerStatus || !scalarLabels.has(field.label.trim().toLowerCase()),
  )]) {
    // Combine only the same literal statement. A different qualifier, assessment or
    // structured source keeps its own evidence. Sections combine timeline rows separately.
    if (field.value && field.structuredValue === undefined && !field.timelineEntries && !field.providerStatus &&
        collectionLabels.has(field.label.toLowerCase())) {
      const key = JSON.stringify([field.label.toLowerCase(), field.value.trim().toLowerCase(),
        field.evidence, field.reasoning]);
      const previous = statements.get(key);
      if (previous !== undefined) {
        const original = merged[previous]!;
        merged[previous] = { ...original, sourceUrls: [...new Set([...original.sourceUrls, ...field.sourceUrls])] };
        continue;
      }
      statements.set(key, merged.length);
    }
    merged.push(field);
  }
  return merged;
}
