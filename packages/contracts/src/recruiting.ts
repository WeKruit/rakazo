import { EmailNoticeSchema, EmailOwnerSchema } from "./email-notice.js";
import {
  ArchiveMailMaterialInput,
  ListMailMaterialsTool,
  ReadMailDispositionInput,
  ReadMailFilesInput,
  ResolveMailMaterialsInput,
} from "./recruiting-mail-material.js";

export * from "./recruiting-mail-material.js";

import {
  type RecruitingEmploymentRule,
  RecruitingEmploymentRuleSchema,
} from "./recruiting-employment.js";
import {
  RecruitingRequestProgressSchema,
  RecruitingSearchBudgetInputSchema,
  RecruitingSearchBudgetProposalSchema,
} from "./recruiting-request-progress.js";

export * from "./recruiting-candidate-text.js";
export * from "./recruiting-employment.js";

import {
  RecruitingCandidateRankingGroupSchema,
  RecruitingCandidateRankingSchema,
} from "./recruiting-candidate-ranking.js";

export * from "./recruiting-candidate-ranking.js";

import { ListRecruitingCandidatesInput, RolePeopleCountsSchema } from "./recruiting-candidate-filters.js";
import { RecruitingClientCompanyChangeSchema } from "./recruiting-client-company.js";
import { RecruitingId } from "./recruiting-identifiers.js";

export * from "./recruiting-candidate-filters.js";
export * from "./recruiting-identifiers.js";

import * as z from "zod";
import { ATTACHMENT_MAX_COUNT } from "./attachments.js";
import { ArtifactJsonStringPathSchema } from "./builtin-tools.js";
import { Id, IsoDate, NonblankText as Text } from "./ids.js";
import { RecruitingCrmCandidateSyncSchema, RecruitingCrmTargetSchema } from "./recruiting-crm.js";

export const ReadRecruitingSourceInput = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("role"),
    threadId: Id,
    roleRevisionId: RecruitingId,
    sourceRefId: RecruitingId,
  }),
]);
export type ReadRecruitingSourceInput = z.infer<typeof ReadRecruitingSourceInput>;

const Revision = z.number().int().positive();

/** artifactId is the native Artifact row for one exact version, never a family/name lookup. */
export const RecruitingArtifactRefSchema = z
  .strictObject({
    artifactId: RecruitingId,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .readonly();
export type RecruitingArtifactRef = z.infer<typeof RecruitingArtifactRefSchema>;

const ArtifactAnchor = z.strictObject({
  kind: z.literal("artifact"),
  artifact: RecruitingArtifactRefSchema,
  locator: Text,
}).readonly();

/** ACLs, the file fingerprint and the read receipt are checked on save; the quote is not matched to text. */
export const RecruitingSourceRefSchema = z
  .strictObject({
    id: RecruitingId.describe(
      "One local ID identifies one exact full reference across the role and all criteria. Reuse it only with the unchanged full object; different quotes require different IDs, even from the same artifact.",
    ),
    kind: z.enum([
      "provider_report",
      "original_material",
      "candidate_statement",
      "recruiter_verified",
    ]),
    anchor: z.discriminatedUnion("kind", [
      z
        .strictObject({ kind: z.literal("message"), messageId: RecruitingId, locator: Text })
        .readonly(),
      ArtifactAnchor,
    ]),
    readState: z.enum(["read", "unread", "unavailable"]),
    readAt: IsoDate.nullable(),
    url: z.httpUrl().optional(),
    quote: Text.optional(),
  })
  .superRefine((source, ctx) => {
    if ((source.readState === "unread") !== (source.readAt === null)) {
      ctx.addIssue({ code: "custom", path: ["readAt"], message: "Record the read/attempt time" });
    }
    if (source.readState !== "read" && source.quote !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "Unread material cannot provide a quote",
      });
    }
  })
  .readonly();
export type RecruitingSourceRef = z.infer<typeof RecruitingSourceRefSchema>;
const sourceRefGuidance =
  "Full source reference objects, never source ID strings. Copy native anchors and read metadata exactly.";
const SourceRefs = z
  .array(RecruitingSourceRefSchema)
  .readonly()
  .describe(sourceRefGuidance);
const Questions = z.array(Text).readonly();

export type RecruitingCriterionExpression =
  | Readonly<{
      kind: "atom";
      id: string;
      statement: string;
      employmentRule?: RecruitingEmploymentRule;
    }>
  | Readonly<{ kind: "all" | "any"; items: readonly RecruitingCriterionExpression[] }>
  | Readonly<{ kind: "not"; item: RecruitingCriterionExpression }>;

export const RecruitingCriterionExpressionSchema: z.ZodType<RecruitingCriterionExpression> = z.lazy(
  () =>
    z.discriminatedUnion("kind", [
      z
        .strictObject({
          kind: z.literal("atom"),
          id: RecruitingId,
          statement: Text,
          employmentRule: RecruitingEmploymentRuleSchema.optional(),
        })
        .readonly(),
      z
        .strictObject({
          kind: z.enum(["all", "any"]),
          items: z.array(RecruitingCriterionExpressionSchema).min(1).readonly(),
        })
        .readonly(),
      z
        .strictObject({ kind: z.literal("not"), item: RecruitingCriterionExpressionSchema })
        .readonly(),
    ]),
);

/**
 * P5's count rule for one requirement, from the recruiter's words (user card 12-11 12:52): set when
 * the recruiter said people count only once it is confirmed. When to set it is in the instructions.
 */
const ConfirmationRequired = z.literal(true).optional();

const VerificationMethod = z
  .enum(["profile", "spoken_language"])
  .optional()
  .describe(
    "Classify a new requirement by its meaning. Use spoken_language when meeting it requires human language proficiency, including any stated level. Use profile for other requirements.",
  );

export const RecruitingCriterionSchema = z
  .strictObject({
    id: RecruitingId,
    priority: z.enum(["hard", "preferred"]),
    verificationMethod: VerificationMethod,
    confirmationRequired: ConfirmationRequired,
    expression: RecruitingCriterionExpressionSchema,
    sourceRefs: z.array(RecruitingSourceRefSchema).min(1).readonly(),
    definitionQuestions: Questions,
  })
  .readonly();
export type RecruitingCriterion = z.infer<typeof RecruitingCriterionSchema>;

function validateRoleCriteria(
  criteria: readonly Pick<RecruitingCriterion, "id" | "expression">[],
  ctx: z.RefinementCtx,
): void {
  if (new Set(criteria.map((criterion) => criterion.id)).size !== criteria.length) {
    ctx.addIssue({ code: "custom", message: "Criterion IDs must be unique" });
  }
  const definitions = new Map<string, string>();
  const pending = criteria.map((criterion) => criterion.expression);
  for (let expression = pending.pop(); expression; expression = pending.pop()) {
    if (expression.kind === "atom") {
      const previous = definitions.get(expression.id);
      if (
        previous !== undefined &&
        previous !== JSON.stringify([expression.statement, expression.employmentRule ?? null])
      ) {
        ctx.addIssue({ code: "custom", message: "An atom ID must have one definition" });
      }
      definitions.set(
        expression.id,
        JSON.stringify([expression.statement, expression.employmentRule ?? null]),
      );
    } else if (expression.kind === "not") {
      pending.push(expression.item);
    } else {
      pending.push(...expression.items);
    }
  }
}

const BriefOrigin = z.enum(["user_instruction", "jd", "hm", "inferred"]);
const SearchFilterEdit = z.strictObject({
  id: RecruitingId,
  statement: Text,
  mode: z.enum(["include", "exclude", "prefer"]),
});
const SearchFilters = z
  .array(
    SearchFilterEdit.extend({
      origin: BriefOrigin,
      sourceRefIds: z.array(RecruitingId).default([]),
    }),
  )
  .refine(
    (filters) => new Set(filters.map((filter) => filter.id)).size === filters.length,
    "Search filter IDs must be unique",
  );

export const RecruitingBriefDraftSchema = z.strictObject({
  searchFilters: SearchFilters.default([]),
  fields: z.array(
    z.strictObject({
      key: Text,
      value: Text.nullable(),
      origin: BriefOrigin,
      state: z.enum(["known", "missing", "conflict"]),
      consequential: z
        .boolean()
        .default(false)
        .describe("True when this field changes who is searched for."),
      sourceRefIds: z
        .array(RecruitingId)
        .default([])
        .describe(
          "Leave empty: the server cites the recruiter's message that holds a user_instruction value and the role's material for a JD fact. Name a source ID only to cite a different reference.",
        ),
    }),
  ),
  questions: z
    .array(
      z.strictObject({
        id: RecruitingId,
        fieldKey: Text,
        question: Text,
        answeredBySourceRefId: RecruitingId.nullable(),
      }),
    )
    .default([]),
  rules: z
    .array(
      z.strictObject({
        criterionId: RecruitingId,
        origin: BriefOrigin,
        effect: z.enum(["flag", "reject"]),
        sourceRefIds: z.array(RecruitingId),
      }),
    )
    .default([])
    .describe(
      "Leave empty: each criterion gets the rule its priority implies (hard rejects, preferred flags). List a rule only to differ from that; inferred rules are flag-only and require a preferred criterion.",
    ),
});
export type RecruitingBriefDraft = z.infer<typeof RecruitingBriefDraftSchema>;

export function recruitingCriterionText(expression: RecruitingCriterionExpression): string {
  if (expression.kind === "atom") return expression.statement;
  if (expression.kind === "not") return `not (${recruitingCriterionText(expression.item)})`;
  return `(${expression.items.map(recruitingCriterionText).join(expression.kind === "all" ? " and " : " or ")})`;
}

/** The sourcing portion of a saved role revision, shared by the role agent and search provider. */
export function recruitingSearchBriefMarkdown(role: {
  criteria: readonly RecruitingCriterion[];
  preferences?: readonly string[];
  brief?: Pick<RecruitingBriefDraft, "fields" | "searchFilters"> | null;
  ideals?: unknown;
}): string {
  const ideals = RecruitingRoleIdealsSchema.safeParse(role.ideals ?? {}).data ?? EMPTY_RECRUITING_ROLE_IDEALS;
  const sections = [
    ["Requirements", role.criteria.filter(c => c.priority === "hard").map(c => recruitingCriterionText(c.expression))],
    ["Preferences", [...new Set([
      ...role.criteria.filter(c => c.priority === "preferred").map(c => recruitingCriterionText(c.expression)),
      ...(role.preferences ?? []).map(line => line.trim()).filter(Boolean),
    ])]],
    ["Search filters", (role.brief?.searchFilters ?? []).map(f => `${f.mode}: ${f.statement}`)],
    ["Search context", (role.brief?.fields ?? []).filter(f => f.consequential && f.state === "known" && f.value).map(f => `${f.key}: ${f.value}`)],
    ["Ideal people (find people like them)", ideals.people.map(p => [p.name ? `${p.name}, ${p.linkedinUrl}` : p.linkedinUrl, ...p.reasons].join("; "))],
    ["Ideal companies", ideals.companies],
    ["Ideal industries", ideals.industries],
    ["Ideal backgrounds (people who have done this)", ideals.backgrounds],
  ] as const;
  return sections.filter(([, lines]) => lines.length).map(([title, lines]) =>
    `## ${title}\n${lines.map(line => `- ${line}`).join("\n")}`
  ).join("\n\n");
}
/**
 * A saved brief. Briefs saved while a confirmation step existed carry a `confirmation` field;
 * it is dropped on read so those roles still load.
 */
const SavedRecruitingBriefSchema = z.preprocess((value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { confirmation: _, ...brief } = value as Record<string, unknown>;
  return brief;
}, RecruitingBriefDraftSchema);

export const EditRecruitingCriteriaInput = z
  .strictObject({
    threadId: RecruitingId,
    roleId: RecruitingId,
    expectedRevision: Revision,
    searchFilters: z
      .array(SearchFilterEdit)
      .refine(
        (filters) => new Set(filters.map((filter) => filter.id)).size === filters.length,
        "Search filter IDs must be unique",
      )
      .optional(),
    criteria: z
      .array(
        z.strictObject({
          criterionId: RecruitingId,
          priority: z.enum(["hard", "preferred"]),
          verificationMethod: VerificationMethod,
          atoms: z
            .array(
              z.union([
                z.strictObject({ atomId: RecruitingId, statement: Text }),
                z.strictObject({
                  atomId: RecruitingId,
                  employmentRule: RecruitingEmploymentRuleSchema,
                }),
              ]),
            )
            .min(1)
            .refine(
              (atoms) => new Set(atoms.map((atom) => atom.atomId)).size === atoms.length,
              "Atom IDs must be unique",
            ),
        }),
      )
      .refine(
        (criteria) =>
          new Set(criteria.map((criterion) => criterion.criterionId)).size === criteria.length,
        "Criterion IDs must be unique",
      ),
  })
  .superRefine((input, ctx) => {
    if (!input.criteria.length && input.searchFilters === undefined)
      ctx.addIssue({
        code: "custom",
        path: ["criteria"],
        message: "Provide criteria or search filter edits",
      });
  });
export type EditRecruitingCriteriaInput = z.infer<typeof EditRecruitingCriteriaInput>;

/** Return a role to its previous requirements version, as a new version (the page's undo). */
export const RestorePreviousRecruitingCriteriaInput = z.strictObject({
  threadId: RecruitingId,
  roleId: RecruitingId,
  expectedRevision: Revision,
});
export type RestorePreviousRecruitingCriteriaInput = z.infer<
  typeof RestorePreviousRecruitingCriteriaInput
>;

/**
 * The recruiter's soft preferences for a role beyond its requirements: people they hold up as
 * ideal (with the concrete reasons, once stated), companies and industries they prefer, and the
 * kinds of background or work they describe without naming anyone (backgrounds). They guide
 * the search and the judge's comparison; they never exclude a person or count toward a request.
 */
export const RecruitingRoleIdealsSchema = z
  .strictObject({
    people: z
      .array(
        z.strictObject({
          linkedinUrl: z.httpUrl(),
          name: Text.nullable().default(null),
          reasons: z.array(Text).default([]),
        }),
      )
      .default([]),
    companies: z.array(Text).default([]),
    industries: z.array(Text).default([]),
    backgrounds: z.array(Text).default([]),
  })
  .describe(
    "Ideal people (with why), companies, industries and described backgrounds: preferences, never requirements.",
  )
  .superRefine((ideals, ctx) => {
    const people = ideals.people.map((person) => person.linkedinUrl);
    for (const list of [people, ideals.companies, ideals.industries, ideals.backgrounds])
      if (new Set(list).size !== list.length)
        ctx.addIssue({ code: "custom", message: "Each ideal is listed once" });
  });
export type RecruitingRoleIdeals = z.infer<typeof RecruitingRoleIdealsSchema>;
export const EMPTY_RECRUITING_ROLE_IDEALS: RecruitingRoleIdeals = {
  people: [],
  companies: [],
  industries: [],
  backgrounds: [],
};

/** The page's edit of a role's ideals: the whole set, saved as a new requirements version. */
export const EditRecruitingRoleIdealsInput = z.strictObject({
  threadId: RecruitingId,
  roleId: RecruitingId,
  expectedRevision: Revision,
  ideals: RecruitingRoleIdealsSchema,
});
export type EditRecruitingRoleIdealsInput = z.infer<typeof EditRecruitingRoleIdealsInput>;

/**
 * The recruiter's page edit of a role's facts (brief fields such as salary_range, location,
 * visa_sponsorship, skills_needed): set each to the recruiter's words, or clear it with null.
 */
export const EditRecruitingRoleFactsInput = z.strictObject({
  threadId: RecruitingId,
  roleId: RecruitingId,
  expectedRevision: Revision,
  set: z
    .array(
      z.strictObject({
        key: Text.max(60),
        value: Text.max(2000).nullable(),
        /** Whether the fact changes who is searched for; a saved field keeps its own. */
        consequential: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(20)
    .refine((set) => new Set(set.map((item) => item.key)).size === set.length, "Each fact is set once"),
});
export type EditRecruitingRoleFactsInput = z.infer<typeof EditRecruitingRoleFactsInput>;

/** The recruiter's page edit of a role's must-haves and nice-to-haves: add, reword or move, remove. */
export const EditRecruitingRequirementsInput = z.strictObject({
  threadId: RecruitingId,
  roleId: RecruitingId,
  expectedRevision: Revision,
  add: z
    .array(z.strictObject({ statement: Text, priority: z.enum(["hard", "preferred"]) }))
    .max(20)
    .optional(),
  change: z
    .array(
      z.strictObject({
        criterionId: RecruitingId,
        statement: Text.optional(),
        priority: z.enum(["hard", "preferred"]).optional(),
      }),
    )
    .max(50)
    .optional(),
  remove: z.array(RecruitingId).max(50).optional(),
});
export type EditRecruitingRequirementsInput = z.infer<typeof EditRecruitingRequirementsInput>;

const RoleDefinition = {
  brief: RecruitingBriefDraftSchema.nullable().optional(),
  ideals: RecruitingRoleIdealsSchema.optional(),
  sourceRefs: z.array(RecruitingSourceRefSchema).readonly(),
  criteria: z.array(RecruitingCriterionSchema).superRefine(validateRoleCriteria).readonly(),
  preferences: z.array(Text).readonly(),
  definitionQuestions: Questions,
};

export const RecruitingRoleSchema = z.strictObject({
  id: RecruitingId,
  spaceId: RecruitingId,
  userId: RecruitingId,
  sourceThreadId: RecruitingId,
  title: Text,
  revision: Revision,
  currentRevisionId: RecruitingId,
});
export type RecruitingRole = z.infer<typeof RecruitingRoleSchema>;

export const RecruitingRoleRevisionSchema = z
  .strictObject({
    id: RecruitingId,
    roleId: RecruitingId,
    revision: Revision,
    ...RoleDefinition,
    brief: SavedRecruitingBriefSchema.nullable().optional(),
    createdAt: IsoDate,
  })
  .readonly();
export type RecruitingRoleRevision = z.infer<typeof RecruitingRoleRevisionSchema>;

const RecruitingCandidateEvidenceReference = {
  providerTaskId: RecruitingId,
  roleRevisionId: RecruitingId,
  effectId: RecruitingId,
  rowIndex: z.number().int().nonnegative(),
  artifactRef: RecruitingArtifactRefSchema,
};
/** The calibration sample is the first ten people shown; they are shown as each search returns them. */
export const RECRUITING_CALIBRATION_ROUND_SIZE = 10;
/** The most people one posted round can list. */
export const RECRUITING_ROUND_MAX_PEOPLE = 50;
export const RECRUITING_SEARCH_TARGET_MAX = 10_000;

export const RecruitingActionDeliveryStateSchema = z.enum([
  "prepared",
  "sending",
  "accepted",
  "rejected",
  "unknown",
  "superseded",
]);
export type RecruitingActionDeliveryState = z.infer<typeof RecruitingActionDeliveryStateSchema>;

export const RECRUITING_CANDIDATE_OUTPUT_SCHEMA = "candidate_output_v1" as const;
export const RecruitingCandidateOutputRowSchema = z.looseObject({
  name: z.string().nullable(),
  linkedin_url: z.string().nullable(),
  current_title: z.string().nullable(),
  current_company: z.string().nullable(),
  location: z.string().nullable(),
  resume_url: z.string().nullable(),
  evidence_urls: z.array(z.string()).readonly().nullable(),
});
export type RecruitingCandidateOutputRow = z.infer<typeof RecruitingCandidateOutputRowSchema>;
export const RECRUITING_CANDIDATE_OUTPUT_JSON_SCHEMA = z.toJSONSchema(
  RecruitingCandidateOutputRowSchema,
);
export const RecruitingCandidateOutputSchemaId = z.literal(RECRUITING_CANDIDATE_OUTPUT_SCHEMA);
export const RecruitingCandidateProfileSchema = z.strictObject({
  name: z.string().nullable(),
  title: z.string().nullable(),
  company: z.string().nullable(),
  location: z.string().nullable(),
  linkedinUrl: z.httpUrl().nullable(),
  resumeUrl: z.httpUrl().nullable(),
  evidenceUrls: z.array(z.httpUrl()).readonly().nullable(),
  issues: z.array(z.string()).readonly(),
});
export type RecruitingCandidateProfile = z.infer<typeof RecruitingCandidateProfileSchema>;

/** One saved native read, not a new search or a provider task state. */
export const RecruitingResearchSavedObservationSchema = z.strictObject({
  effectId: RecruitingId,
  providerTaskId: RecruitingId,
  roleRevisionId: RecruitingId,
  runId: RecruitingId,
  rowCount: z.number().int().nonnegative().nullable(),
  observedAt: IsoDate,
  requestCursor: z.string().nullable(),
  artifactRef: RecruitingArtifactRefSchema,
});

export const RecruitingResearchObservationSchema = z.strictObject({
  deliveryState: z.enum(["accepted", "rejected", "unknown"]),
  providerTaskId: RecruitingId.nullable(),
  observedProviderState: z.string().nullable(),
  done: z.boolean().nullable(),
  // No inspected receipt proves application of an exact local role revision.
  providerApplicationConfirmed: z.literal(false),
  automaticRetry: z.literal(false),
  usage: z
    .array(
      z.strictObject({
        scope: z.literal("task"),
        unit: z.literal("credits"),
        amount: z.number().nonnegative(),
      }),
    )
    .nullable(),
  rows: z.array(z.unknown()).optional(),
  nextCursor: z.string().nullable().optional(),
  outputId: z.string().nullable().optional(),
  refusalCode: z.string().optional(),
  retryAfterSeconds: z.number().nonnegative().optional(),
});
export type RecruitingResearchObservation = z.infer<typeof RecruitingResearchObservationSchema>;

/** Existing immutable native read Artifact bytes, including the original opaque request. */
export const RecruitingResearchReadArtifactSchema = z
  .strictObject({
    version: z.literal(1),
    taskId: RecruitingId,
    actionId: RecruitingId,
    operation: z.enum(["status", "rows"]),
    effectId: RecruitingId,
    request: z.record(z.string(), z.unknown()),
    providerResult: z.unknown(),
    observation: RecruitingResearchObservationSchema,
  })
  .superRefine((snapshot, ctx) => {
    const { rows, nextCursor, outputId, deliveryState } = snapshot.observation;
    if (
      (snapshot.operation === "rows" && deliveryState === "accepted" && rows === undefined) ||
      ((snapshot.operation !== "rows" || deliveryState !== "accepted") &&
        (rows !== undefined || nextCursor !== undefined || outputId !== undefined))
    )
      ctx.addIssue({
        code: "custom",
        path: ["observation", "rows"],
        message: "Only accepted rows receipts provide result rows",
      });
  });
export type RecruitingResearchReadArtifact = z.infer<typeof RecruitingResearchReadArtifactSchema>;

const SelectionRange = {
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
};
export const RecruitingSourceSelectionSchema = z
  .discriminatedUnion("kind", [
    z
      .strictObject({
        kind: z.literal("message_text"),
        blockIndex: z.number().int().nonnegative(),
        ...SelectionRange,
      })
      .readonly(),
    z.strictObject({ kind: z.literal("artifact_text"), ...SelectionRange }).readonly(),
    z
      .strictObject({
        kind: z.literal("artifact_json_string"),
        path: ArtifactJsonStringPathSchema,
        ...SelectionRange,
      })
      .readonly(),
  ])
  .refine((selection) => selection.end > selection.start, {
    message: "Selection end must follow its start",
  });
export type RecruitingSourceSelection = z.infer<typeof RecruitingSourceSelectionSchema>;

/** Selection offsets are UTF-16 positions in one native text block or exact artifact string. */
export const RecruitingAssessmentSourceRefSchema = RecruitingSourceRefSchema.unwrap()
  .safeExtend({
    quote: z.string().min(1).optional(),
    selection: RecruitingSourceSelectionSchema.optional(),
  })
  .superRefine((source, ctx) => {
    if (source.readState === "read") {
      if (source.quote === undefined || source.selection === undefined) {
        ctx.addIssue({
          code: "custom",
          message: "Read assessment evidence requires a quote and selection",
        });
      } else if (
        (source.anchor.kind === "message") !==
        (source.selection.kind === "message_text")
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["selection"],
          message: "Selection must match its source anchor",
        });
      }
    } else if (source.quote !== undefined || source.selection !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "Unread or unavailable evidence cannot provide a quote or selection",
      });
    }
  })
  .readonly();
export type RecruitingAssessmentSourceRef = z.infer<typeof RecruitingAssessmentSourceRefSchema>;

// Runtime supplies identity. Closed inputs also reject identity fields rather than stripping them.
export const CreateRecruitingRoleInput = z.strictObject({
  sourceThreadId: RecruitingId,
  expectedRevision: z.literal(0),
  title: Text,
  ...RoleDefinition,
  sourceRefs: z.array(RecruitingSourceRefSchema).min(1).readonly(),
});
export type CreateRecruitingRoleInput = z.infer<typeof CreateRecruitingRoleInput>;

export const ReviseRecruitingRoleInput = z.strictObject({
  roleId: RecruitingId,
  expectedRevision: Revision,
  title: Text,
  ...RoleDefinition,
  sourceRefs: z.array(RecruitingSourceRefSchema).min(1).readonly(),
});
export type ReviseRecruitingRoleInput = z.infer<typeof ReviseRecruitingRoleInput>;

export const RecruitingHumanIntentSchema = z.strictObject({
  basis: z.enum(["direct", "inferred"]),
  quote: Text.describe("What the human said, in their words."),
});
export type RecruitingHumanIntent = z.infer<typeof RecruitingHumanIntentSchema>;

const ScopedFeedback = {
  roleId: RecruitingId,
  expectedRoleRevision: Revision,
  summary: Text,
  intent: RecruitingHumanIntentSchema,
  sourceRefs: SourceRefs,
};
const CandidateRevisions = z.array(
  z.strictObject({
    candidateKey: RecruitingId,
    expectedRevision: z.number().int().nonnegative(),
  }),
);
function validateCandidateDecision(
  input: {
    candidateKeys: string[];
    candidateRevisions?: { candidateKey: string }[];
    operation?: string;
    choice?: string;
  },
  ctx: z.RefinementCtx,
) {
  const decision = input.operation ?? input.choice;
  if (!["hold", "pass", "resume"].includes(decision ?? "")) return;
  const revisions = input.candidateRevisions;
  if (
    !revisions ||
    revisions.length !== input.candidateKeys.length ||
    new Set(revisions.map((item) => item.candidateKey)).size !== revisions.length ||
    revisions.some((item) => !input.candidateKeys.includes(item.candidateKey))
  )
    ctx.addIssue({
      code: "custom",
      path: ["candidateRevisions"],
      message: "Provide one current revision for every selected candidate",
    });
}
const CandidateFeedback = z.strictObject({
  ...ScopedFeedback,
  target: z.literal("candidate"),
  removeFromRole: z
    .boolean()
    .optional()
    .describe(
      "With pass: also take these people off the role (its lists, counts and sends); they stay excluded from its searches. resume puts them back.",
    ),
  fit: z
    .enum(["good_example", "not_fit", "withdrawn"])
    .optional()
    .describe(
      'For review: which way the recruiter\'s own words went on these people. "good_example" when they praised them or want more like them, "not_fit" when they turned them down, "withdrawn" when they took that back. Leave it out otherwise. One kind per call.',
    ),
  candidateRevisions: CandidateRevisions.optional(),
  candidateKeys: z
    .array(RecruitingId)
    .min(1)
    .refine((keys) => new Set(keys).size === keys.length, "Candidate keys must be unique"),
});
export const RecruitingFeedbackInputSchema = z.discriminatedUnion("target", [
  z.strictObject({ ...ScopedFeedback, target: z.literal("role"), operation: z.literal("revise") }),
  // approve: the recruiter's own words accept the current calibration round and allow scale.
  z
    .strictObject({
      ...ScopedFeedback,
      target: z.literal("round"),
      operation: z.enum(["scope", "approve", "reject"]),
      round: z.number().int().positive().optional(),
    })
    .superRefine((value, ctx) => {
      if (value.operation === "reject" && !value.round)
        ctx.addIssue({
          code: "custom",
          path: ["round"],
          message: "Name the calibration round the recruiter explicitly rejected.",
        });
    }),
  z.discriminatedUnion("operation", [
    CandidateFeedback.extend({ operation: z.literal("pass") }),
    CandidateFeedback.extend({
      operation: z.enum(["review", "hold", "resume"]),
      removeFromRole: z.literal(false).optional().describe("Only pass can remove a person from the role."),
    }),
  ])
    .superRefine(validateCandidateDecision)
    .superRefine((input, ctx) => {
      if (input.fit && input.operation !== "review")
        ctx.addIssue({ code: "custom", path: ["fit"], message: "fit belongs to review feedback" });
    }),
]);
export type RecruitingFeedbackInput = z.infer<typeof RecruitingFeedbackInputSchema>;

export const RecruitingFeedbackChoiceSchema = z.enum([
  "good_example",
  "not_fit",
  "skip",
  "hold",
  "pass",
  "resume",
]);
export const RecruitingCandidateFeedbackSelectionSchema = z
  .strictObject({
    roleId: RecruitingId,
    roleRevisionId: RecruitingId,
    expectedRoleRevision: Revision,
    candidateKeys: z
      .array(RecruitingId)
      .min(1)
      .refine((keys) => new Set(keys).size === keys.length, "Candidate keys must be unique"),
    choice: RecruitingFeedbackChoiceSchema,
    candidateRevisions: CandidateRevisions.optional(),
  })
  .superRefine(validateCandidateDecision);
export type RecruitingCandidateFeedbackSelection = z.infer<
  typeof RecruitingCandidateFeedbackSelectionSchema
>;
export const RecruitingFeedbackRecordSchema = z.strictObject({
  id: RecruitingId,
  createdAt: IsoDate,
  roleRevisionId: RecruitingId,
  feedback: RecruitingFeedbackInputSchema,
  source: RecruitingSourceRefSchema,
  choice: RecruitingFeedbackChoiceSchema.optional(),
});
export type RecruitingFeedbackRecord = z.infer<typeof RecruitingFeedbackRecordSchema>;
export const ListRecruitingFeedbackInput = z.strictObject({
  roleId: RecruitingId,
  candidateKey: RecruitingId.optional(),
  limit: z.number().int().min(1).max(50).default(20),
  before: RecruitingId.optional(),
});
export const ListRecruitingFeedbackOutput = z.strictObject({
  feedback: z.array(RecruitingFeedbackRecordSchema),
  nextCursor: RecruitingId.nullable(),
});

const RoleToolDefinition = {
  ...RoleDefinition,
  // Runtime adds the verified human source; supplied JD/material references retain their ACLs.
  sourceRefs: SourceRefs,
  criteria: z
    .array(RecruitingCriterionSchema.unwrap().extend({ sourceRefs: SourceRefs }))
    .superRefine(validateRoleCriteria)
    .readonly(),
  intent: RecruitingHumanIntentSchema,
};

export const RecruitingRoleToolInputSchema = z.discriminatedUnion("operation", [
  // No create: a role is saved when its conversation opens (delegate_work new_role), and its own
  // conversation's agent changes it from then on.
  z.strictObject({ operation: z.literal("read") }),
  z.strictObject({
    operation: z.literal("revise"),
    roleId: RecruitingId,
    expectedRevision: Revision,
    title: Text,
    ...RoleToolDefinition,
  }),
  // Partial revise: send only what changes; the server merges it onto expectedRevision.
  z.strictObject({
    operation: z.literal("update"),
    roleId: RecruitingId,
    expectedRevision: Revision,
    intent: RecruitingHumanIntentSchema,
    title: Text.optional(),
    brief: RoleToolDefinition.brief,
    sourceRefs: SourceRefs.optional(),
    criteria: z
      .strictObject({
        upsert: z
          .array(RecruitingCriterionSchema.unwrap().extend({ sourceRefs: SourceRefs }))
          .readonly()
          .optional(),
        remove: z.array(RecruitingId).readonly().optional(),
      })
      .optional(),
    preferences: RoleToolDefinition.preferences.optional(),
    ideals: RoleToolDefinition.ideals,
    definitionQuestions: RoleToolDefinition.definitionQuestions.optional(),
  }),
  // Reversible hide: sets/clears archivedAt without a new revision; people and research stay.
  z.strictObject({
    operation: z.literal("archive"),
    roleId: RecruitingId,
    expectedRevision: Revision,
    intent: RecruitingHumanIntentSchema,
  }),
  z.strictObject({
    operation: z.literal("unarchive"),
    roleId: RecruitingId,
    expectedRevision: Revision,
    intent: RecruitingHumanIntentSchema,
  }),
  z.strictObject({
    operation: z.literal("bind"),
    roleId: RecruitingId.nullable(),
    intent: RecruitingHumanIntentSchema,
  }),
]);
export type RecruitingRoleToolInput = z.infer<typeof RecruitingRoleToolInputSchema>;

/** recruiting_role's change to the role's client company context; not part of the role's versions. */
export const RecruitingRoleClientInputSchema = z.strictObject({
  operation: z.literal("client"),
  roleId: RecruitingId,
  /** Files the role under this client company by name, as the role menu's Client does. */
  company: Text.max(120).optional(),
  change: RecruitingClientCompanyChangeSchema.optional(),
  /** What an email needs about the company that neither the record nor a web search gave. */
  missing: z.array(Text.max(120)).max(10).optional(),
  intent: RecruitingHumanIntentSchema,
});
export type RecruitingRoleClientInput = z.infer<typeof RecruitingRoleClientInputSchema>;

const CurrentRecruiterMessage = z.strictObject({
  kind: z.literal("recruiter_verified"),
  anchor: z.strictObject({ kind: z.literal("message") }),
});

// The agent cites the artifact it read. fillRecruitingRoleArgs supplies the read time
// from the receipt or file before the complete source is checked on write.
const AgentSourceRefs = z.array(z.union([
  RecruitingSourceRefSchema,
  z.strictObject({
    ...RecruitingSourceRefSchema.unwrap().shape,
    kind: z.literal("original_material"),
    anchor: ArtifactAnchor,
    readState: z.literal("read"),
  }).omit({ readAt: true }),
])).readonly().describe(sourceRefGuidance);

/**
 * A requirement as the agent writes it: its id, priority and the requirement word for word. The
 * runtime adds the atom, the citation of the message the call acts for and empty definition
 * questions (normalizeRecruitingRoleArgs), so the model never writes bookkeeping it is not shown.
 * A requirement built from parts (all/any/not) is written as a full criterion.
 */
const RecruitingAgentCriterionSchema = z.union([
  z.strictObject({
    id: RecruitingId,
    priority: z.enum(["hard", "preferred"]),
    statement: Text,
    verificationMethod: VerificationMethod,
    confirmationRequired: ConfirmationRequired,
    employmentRule: RecruitingEmploymentRuleSchema.optional(),
    sourceRefs: z.union([AgentSourceRefs, z.array(CurrentRecruiterMessage).length(1)]).optional(),
    definitionQuestions: Questions.optional(),
  }),
  RecruitingCriterionSchema.unwrap().extend({
    statement: Text.optional().describe("If supplied alongside an atom, repeat that atom's exact statement."),
    sourceRefs: AgentSourceRefs,
    definitionQuestions: Questions.optional(),
  }),
]);
// The tool text states once what intent carries; repeating it on every operation cost its length five times.
const AgentIntent = RecruitingHumanIntentSchema;

/** The ideals as the agent writes them: the tool input's schema, without its defaults and bounds. */
const AgentIdeals = z
  .object({
    people: z
      .array(
        z.object({
          linkedinUrl: z.string(),
          name: z.string().optional(),
          reasons: z.array(z.string()).optional(),
        }),
      )
      .optional(),
    companies: z.array(z.string()).optional(),
    industries: z.array(z.string()).optional(),
    backgrounds: z.array(z.string()).optional(),
  })
  .optional();

/** recruiting_role as the agent is offered it; the runtime completes it into the tool input. */
// A full rewrite keeps the saved ideals; the agent changes them with update.
const { ideals: _savedIdeals, ...AgentReviseDefinition } = RoleToolDefinition;
export const RecruitingRoleAgentInputSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("read") }),
  z.strictObject({
    operation: z.literal("revise"),
    roleId: RecruitingId,
    expectedRevision: Revision,
    title: Text,
    ...AgentReviseDefinition,
    sourceRefs: AgentSourceRefs,
    criteria: z.array(RecruitingAgentCriterionSchema).readonly(),
    intent: AgentIntent,
  }),
  z.strictObject({
    operation: z.literal("update"),
    roleId: RecruitingId,
    expectedRevision: Revision,
    intent: AgentIntent,
    title: Text.optional(),
    brief: RoleToolDefinition.brief,
    sourceRefs: AgentSourceRefs.optional(),
    criteria: z
      .strictObject({
        upsert: z.array(RecruitingAgentCriterionSchema).readonly().optional(),
        remove: z.array(RecruitingId).readonly().optional(),
      })
      .optional(),
    preferences: RoleToolDefinition.preferences.optional(),
    ideals: AgentIdeals,
    definitionQuestions: RoleToolDefinition.definitionQuestions.optional(),
  }),
  z.strictObject({
    operation: z.literal("archive"),
    roleId: RecruitingId,
    expectedRevision: Revision,
    intent: AgentIntent,
  }),
  z.strictObject({
    operation: z.literal("unarchive"),
    roleId: RecruitingId,
    expectedRevision: Revision,
    intent: AgentIntent,
  }),
  z.strictObject({
    operation: z.literal("bind"),
    roleId: RecruitingId.nullable(),
    intent: AgentIntent,
  }),
  RecruitingRoleClientInputSchema,
]);

const ResearchText = z.string().regex(/\S/, "Text must not be blank");
const GradeText = (max: number) => ResearchText.max(max);
/**
 * One degree as "School | Degree | dates". A degree given as an object is joined into that text:
 * fr 11-21 (8ef94139) Reviewer saves were refused for education objects, and the round waited for
 * the batch to be graded again.
 */
const GradeEducation = z
  .union([z.string(), z.record(z.string(), z.unknown())])
  .transform((degree) =>
    typeof degree === "string"
      ? degree
      : Object.values(degree)
          .filter((value) => typeof value === "string" || typeof value === "number")
          .map(String)
          .filter((value) => value.trim())
          .join(" | ")
          .slice(0, 500),
  )
  .pipe(GradeText(500));
/** One person's grade as the retired quality check saved it; kept to read those stored pages. */
const RecruitingGradeRowSchema = z.object({
  name: GradeText(300),
  linkedin_url: GradeText(500),
  current_title: GradeText(300).nullish(),
  current_company: GradeText(300).nullish(),
  location: GradeText(300).nullish(),
  education: z.array(GradeEducation).max(10).nullish(),
  match_score: z.number().int().min(0).max(100),
  match_tier: z.enum(["Strong", "Promising", "Partial", "Uncertain"]),
  fit_reasons: GradeText(2000),
  concerns: z.array(GradeText(500)).max(10).default([]),
  requirements_assessment: z
    .array(
      z.object({
        requirement: GradeText(500),
        status: z.enum(["met", "not_met", "unknown"]),
        evidence: z.string().max(1000).nullable(),
      }),
    )
    .min(1)
    .max(20),
});
/**
 * The request stored with a grade page the retired quality check saved. Nothing writes one any
 * more; roles that hold such pages still read them.
 */
export const RecruitingStoredGradesRequestSchema = z.strictObject({
  operation: z.literal("save_grades"),
  expectedRoleRevision: z.number().int().positive(),
  rows: z.array(RecruitingGradeRowSchema).min(1).max(20),
});
/** The recruiter's request a discovery serves: its number and any spending ceiling they stated. */
export const RecruitingSearchTargetInputSchema = z.strictObject({
    initialBudget: RecruitingSearchBudgetInputSchema.pick({
      totalUsd: true,
      currency: true,
      currencyExpression: true,
      authorizationQuote: true,
    })
      .extend({ amountExpression: Text.max(150) })
      .nullable()
      .describe(
        "Use null for a request to find people when the recruiter gave no spending cap. A model-session USD reminder or teammate's estimate is not their instruction. Otherwise supply the USD ceiling and exact words from the original recruiter input. Target and limit take effect together before paid discovery.",
      ),
    asked: z.number().int().positive().max(RECRUITING_SEARCH_TARGET_MAX),
    total: z
      .boolean()
      .optional()
      .describe(
        "true when asked is the role total. Omit for \"N more\": the role total becomes everyone already counted plus asked.",
      ),
});
/** The recruiter's own acceptance of the current calibration round, in their words. */
export const RecruitingRoundAcceptanceSchema = z.strictObject({
  summary: Text,
  intent: RecruitingHumanIntentSchema,
});

const EnrichSuppliedProfiles = z.boolean().optional().describe(
  "Set false to save the supplied data without looking up or grading LinkedIn profiles. By default, supplied LinkedIn links are read and graded in the background.",
);

export const RecruitingResearchToolInputSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z
      .literal("set_exclusion_sources")
      .describe(
        "Before discovery, register lists the recruiter designated as previously seen or excluded. For reference-only examples leave exclusions unchanged. Replace the role's historical lists on an explicit change; an empty list clears them.",
      ),
    sourceMessageId: RecruitingId.describe(
      "Recruiter's original instruction in this role, including its forwarded copy.",
    ),
    sources: z.array(
      z.strictObject({
        artifactId: RecruitingId,
        member: z.string().min(1).optional().describe("Exact CSV member path when inside a ZIP."),
        linkedinColumn: z
          .string()
          .min(1)
          .describe("Exact CSV header containing personal LinkedIn profiles."),
      }),
    ),
  }),
  z.strictObject({
    operation: z
      .literal("save_contact")
      .describe(
        "Save one person in this role from whatever the recruiter gave: an email, a LinkedIn link, or only a name (with their company when known), such as a person read from a screenshot or file; new or on a person already saved; a CSV goes through import_csv. Include contacts who must not be emailed. Use the returned candidateKey. A link or email saved later with a by-name person's candidateKey becomes that same person's identity. Does not send or shortlist.",
      ),
    enrichProfiles: EnrichSuppliedProfiles,
    email: z.email().max(320).optional(),
    linkedinUrl: Text.max(500).optional(),
    name: Text.max(300).optional(),
    company: Text.max(300).optional().describe("Their current company, for a person saved by name."),
    candidateKey: RecruitingId.optional().describe(
      "The saved person in this role the recruiter gave this address for. Omit for a new contact.",
    ),
    sourceMessageId: RecruitingId.optional().describe(
      "The recruiter message that supplied this address. For a forwarded assignment, use its original message ID or its local role copy. Include only a name the recruiter supplied. Defaults to the current message.",
    ),
  }),
  RecruitingSearchTargetInputSchema.extend({ operation: z.literal("set_search_target") }),
  z.strictObject({ operation: z.literal("resume_search") }),
  RecruitingSearchBudgetInputSchema.extend({ operation: z.literal("set_search_budget") }).strict(),
  RecruitingSearchBudgetProposalSchema.extend({
    operation: z.literal("propose_search_budget"),
  }).strict(),
  // Marks the exact saved people this round shows the recruiter.
  z.strictObject({
    operation: z.literal("calibration_round"),
    replyLanguage: z.enum(["zh", "en"]).optional().describe("Language of the recruiter conversation for this delivered round; use zh when replying in Chinese, including when the browser menus are English."),
    expectedRoleRevision: Revision,
    // A whole returned batch posts in one round (big-ask round F 12-09: a cap of ten per round left
    // 32 counted people unposted while the role asked whether to post them ten at a time).
    candidateKeys: z
      .array(RecruitingId)
      .min(1)
      .max(RECRUITING_ROUND_MAX_PEOPLE)
      .superRefine((keys, ctx) => {
        const repeated = keys.filter((key, index) => keys.indexOf(key) !== index);
        if (repeated.length)
          ctx.addIssue({
            code: "custom",
            message: `Each person appears once in a round. Repeated: ${[...new Set(repeated)].join(", ")}. Replace each repeat with another saved person's exact candidateKey.`,
          });
      }),
    groupOf: z
      .record(RecruitingId, Text.max(80))
      .optional()
      .describe(
        "Optional. candidateKey → the heading of the group you put this person in, in the recruiter's language and your own words, from how their profile was judged against what the recruiter asked (for example 'Meet everything asked', 'Years on streaming not stated'). People are listed in candidateKeys order and a heading is printed where it changes, so give each group's people together.",
      ),
    requestId: RecruitingId.optional().describe(
      "The current requestId from the search receipt or request_state. A round serving a saved request must name it.",
    ),
  }),
  // People returned by a people-search connector call in this same run, saved as one unassessed page.
  z.strictObject({
    operation: z.literal("save_search"),
    expectedRoleRevision: Revision,
  }),
  // Recruiter-supplied text/csv artifact saved as one unassessed candidate page; values are column names.
  z.strictObject({
    operation: z.literal("import_csv"),
    enrichProfiles: EnrichSuppliedProfiles,
    roleId: RecruitingId,
    expectedRoleRevision: Revision,
    artifactId: RecruitingId,
    mapping: z.strictObject({
      name: ResearchText,
      linkedinUrl: ResearchText.optional(),
      company: ResearchText.optional(),
      title: ResearchText.optional(),
      location: ResearchText.optional(),
      resumeUrl: ResearchText.optional(),
      // The recruiter's own address for each person: kept as their known contact email.
      email: ResearchText.optional(),
    }),
  }),
]);
export type RecruitingResearchToolInput = z.infer<typeof RecruitingResearchToolInputSchema>;
/**
 * recruiting_research as the agent is offered it: a request's target travels as searchTarget on
 * the people-search dispatch (user decision 2026-12-06), so set_search_target is not offered.
 */
export const RecruitingResearchAgentInputSchema = z.discriminatedUnion(
  "operation",
  RecruitingResearchToolInputSchema.options.filter(
    (option) => option.shape.operation.value !== "set_search_target",
  ) as unknown as [typeof RecruitingResearchToolInputSchema.options[number], ...typeof RecruitingResearchToolInputSchema.options[number][]],
);

export const RecruitingAssessmentAskTargetSchema = z.discriminatedUnion("kind", [
  z
    .strictObject({ kind: z.literal("role"), criterionIds: z.array(RecruitingId).readonly() })
    .readonly(),
  z
    .strictObject({
      kind: z.literal("candidate"),
      candidateKey: RecruitingId,
      assessmentVersion: Revision,
      criterionIds: z.array(RecruitingId).readonly(),
    })
    .readonly(),
]);
export type RecruitingAssessmentAskTarget = z.infer<typeof RecruitingAssessmentAskTargetSchema>;

/** One display read followed by a fresh thread binding check; not a serializable DB snapshot. */
export const ReadRecruitingViewInput = z.discriminatedUnion("kind", [
  z
    .strictObject({
      kind: z.literal("candidates"),
      threadId: RecruitingId,
      /**
       * Omitted together on a first open: the read is for the conversation's current role and
       * revision, which the response's workspace names.
       */
      roleId: RecruitingId.optional(),
      roleRevisionId: RecruitingId.optional(),
      query: ListRecruitingCandidatesInput.omit({ roleId: true }),
    })
    .refine((input) => (input.roleId === undefined) === (input.roleRevisionId === undefined), {
      message: "roleId and roleRevisionId go together",
    }),
  z.strictObject({
    kind: z.literal("research"),
    offset: z.number().int().min(0).optional(),
    threadId: RecruitingId,
    roleId: RecruitingId,
    roleRevisionId: RecruitingId,
  }),
]);
export type ReadRecruitingViewInput = z.infer<typeof ReadRecruitingViewInput>;

/** Recruiter-readable projection of one exact retained provider row, never qualification. */
export const RecruitingCandidateReportSchema = z.strictObject({
  fields: z.array(
    z
      .strictObject({
        label: Text,
        value: z.string().nullable(),
        // Retained provider observations, not locally inferred profile facts.
        structuredValue: z.json().optional(),
        sourceIds: z.array(z.string()).optional(),
        sourceUrlsById: z.record(z.string(), z.array(z.httpUrl())).optional(),
        providerStatus: z.enum(["match", "miss", "unclear"]).optional(),
        evidence: z.string().optional(),
        reasoning: z.string().optional(),
        sourceUrls: z.array(z.httpUrl()),
      })
      .refine(
        (field) => field.providerStatus === undefined || field.providerStatus === field.value,
        "Provider display status must preserve the supplied value",
      ),
  ),
  sourceUrls: z.array(z.httpUrl()),
});
export type RecruitingCandidateReport = z.infer<typeof RecruitingCandidateReportSchema>;

const RecruitingCandidateSourceReferenceSchema = z.strictObject({
  report: RecruitingCandidateReportSchema.optional(),
  ...RecruitingCandidateEvidenceReference,
  // A saved search can combine multiple provider runs, so the page may have no single task ID.
  sourceKind: z.enum(["search", "import", "unknown"]).optional(),
  providerTaskId: RecruitingId.nullable(),
  requestCursor: z.string().nullable(),
  outputId: z.string().nullable(),
  observedAt: IsoDate,
});
export const RecruitingCandidateSourceSchema = RecruitingCandidateSourceReferenceSchema.safeExtend({
  crmImports: z.array(RecruitingCrmCandidateSyncSchema),
});
export type RecruitingCandidateSource = z.infer<typeof RecruitingCandidateSourceSchema>;

/** Older page references with a task ID still establish a search; a missing ID proves nothing. */
export function recruitingCandidateSourceKind(
  source?: Pick<RecruitingCandidateSource, "providerTaskId" | "sourceKind">,
): "search" | "import" | "unknown" {
  return source?.sourceKind ?? (source?.providerTaskId ? "search" : "unknown");
}

// Server-written business state; this snapshot is never accepted as native tool input.
export const RecruitingCandidateConsiderationSchema = z.strictObject({
  operation: z.enum(["hold", "pass", "resume"]),
  // Addresses on prior removal receipts stay blocked until this person is resumed.
  removalMessageIds: z.array(RecruitingId).nonempty().optional(),
  source: z.strictObject({
    messageId: RecruitingId,
    threadId: RecruitingId,
    seq: z.number().int().nonnegative(),
    createdAt: IsoDate,
    quote: Text,
    actor: z.strictObject({ userId: RecruitingId, spaceId: RecruitingId }),
  }),
});

// Saved public-profile facts for one person, normalized from a profile-data connector's retained
// result. Field names match the timeline interchange; null means the source did not say.
const ProfileText = z.string().max(4000).nullable();
export const RecruitingProfileExperienceSchema = z.strictObject({
  title: ProfileText,
  company_name: ProfileText,
  /** The people search's stable id for the company, when it gave one. */
  company_id: ProfileText.optional(),
  company_url: ProfileText,
  company_linkedin_url: ProfileText,
  company_logo_url: ProfileText,
  company_industry: ProfileText,
  company_size: ProfileText,
  location: ProfileText,
  start_date: ProfileText,
  end_date: ProfileText,
  is_current: z.boolean().nullable(),
  description: ProfileText,
});
export const RecruitingProfileEducationSchema = z.strictObject({
  school_name: ProfileText,
  /** The people search's stable id for the school (the same id space as companies), when given. */
  school_id: ProfileText.optional(),
  degree: ProfileText,
  field_of_study: ProfileText,
  school_url: ProfileText,
  school_logo_url: ProfileText,
  start_date: ProfileText,
  end_date: ProfileText,
});
/** The sections a public profile states beyond its work history and education. */
export const RecruitingProfileSection = z.enum([
  "skills",
  "projects",
  "certifications",
  "languages",
  "publications",
  "patents",
  "honors",
  "courses",
  "volunteering",
  "organizations",
]);
export const RecruitingProfileEvidence = z.strictObject({
  section: RecruitingProfileSection,
  value: Text.max(4000),
  sourceUrls: z.array(z.httpUrl()).min(1),
});
export const RecruitingSavedProfileSchema = z.strictObject({
  personKey: RecruitingId,
  provider: Text,
  fetchedAt: IsoDate,
  headline: ProfileText,
  summary: ProfileText.optional(),
  skills: z.array(z.string()).optional(),
  profileEvidence: z.array(RecruitingProfileEvidence).optional(),
  /** The sections the profile's own text was last read for; a section added later is read again. */
  statedSections: z.array(RecruitingProfileSection).optional(),
  profileImageUrl: ProfileText,
  /** Historical profiles may predate these facts; every new save writes explicit nulls. */
  email: z.email().nullable().optional(),
  githubUrl: z.httpUrl().nullable().optional(),
  websiteUrl: z.httpUrl().nullable().optional(),
  stackOverflowUrl: z.httpUrl().nullable().optional(),
  experience: z.array(RecruitingProfileExperienceSchema),
  education: z.array(RecruitingProfileEducationSchema),
  /** Public citations the source attached to this person’s education section. */
  educationSourceUrls: z.array(z.httpUrl()).optional(),
});
export type RecruitingSavedProfile = z.infer<typeof RecruitingSavedProfileSchema>;
export type RecruitingProfileExperience = z.infer<typeof RecruitingProfileExperienceSchema>;
export type RecruitingProfileEducation = z.infer<typeof RecruitingProfileEducationSchema>;
/** list reads what is already saved (the cache); save stores a lookup made in this run. */
export const RecruitingProfilesToolInputSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("list"),
    candidateKeys: z.array(RecruitingId).min(1).max(1000),
    /** Also return each saved profile's work history, education and public links. */
    details: z.boolean().optional(),
  }),
  z.strictObject({ operation: z.literal("save"), candidateKey: RecruitingId }),
  z.strictObject({
    operation: z.literal("save_many"),
    candidateKeys: z.array(RecruitingId).min(1).max(1000),
  }),
]);
export type RecruitingProfilesToolInput = z.infer<typeof RecruitingProfilesToolInputSchema>;

/** One current hard requirement for one person, from the saved finding the count reads. */
export const RecruitingRequirementOutcomeSchema = z.strictObject({
  id: z.string(),
  statement: z.string(),
  /** met: sourced confirmation; not_met: sourced contradiction; open: neither yet. */
  status: z.enum(["met", "open", "not_met"]),
});
export type RecruitingRequirementOutcome = z.infer<typeof RecruitingRequirementOutcomeSchema>;

export const RecruitingCandidateQualificationSchema = z.strictObject({
  state: z.enum(["verified", "pending", "ineligible"]),
  reason: z.string(),
  /** Counted by the search's grade: how many current hard requirements have no sourced confirmation. */
  unconfirmed: z.number().int().positive().optional(),
  /** Each current hard requirement's outcome, in the role's order. */
  requirements: z.array(RecruitingRequirementOutcomeSchema).optional(),
});
export type RecruitingCandidateQualification = z.infer<
  typeof RecruitingCandidateQualificationSchema
>;

const CandidateEmailEvidence = {
  emailSource: z.enum(["live_crm", "saved_crm", "candidate_record", "contact_lookup"]).optional(),
  /** Independently observed role-record address when another source supplies the primary address. */
  observedEmail: z.string().optional(),
};

const ContactLookupStatus = z.enum(["not_looked_up", "still_looking", "none_found"]);

export const RecruitingCandidateSchema = z.strictObject({
  ...CandidateEmailEvidence,
  origin: z.literal("recruiter_outreach").optional(),
  email: z.string().nullable().optional(),
  contactLookup: z.union([
    ContactLookupStatus,
    z.object({
      address: z.string(),
      type: z.string().nullable(),
      status: z.string().nullable(),
      /** The person published it on their own profile; otherwise a lookup found it. */
      origin: z.literal("profile").optional(),
      owner: EmailOwnerSchema.optional(),
      notice: EmailNoticeSchema.optional(),
    }),
  ]).optional(),
  qualification: RecruitingCandidateQualificationSchema.optional(),
  ranking: RecruitingCandidateRankingSchema.optional(),
  latestSource: RecruitingCandidateSourceReferenceSchema.optional(),
  savedProfile: RecruitingSavedProfileSchema.nullable().optional(),
  crm: RecruitingCrmCandidateSyncSchema.nullable(),
  /** Distinct person identifiers from verified imports on the candidate's current CRM binding. */
  crmCandidateIds: z.array(z.uuid()).optional(),
  roleId: RecruitingId,
  candidateKey: RecruitingId,
  ...RecruitingCandidateProfileSchema.shape,
  shortlisted: z.boolean(),
  shortlistedAt: IsoDate.nullable(),
  /** Provider match cells; rank/score are comparable only within one saved result. */
  match: z
    .strictObject({
      rank: z.number().nullable(),
      tier: z.string().nullable(),
      score: z.number().nullable(),
    })
    .optional(),
  decision: z.enum(["hold", "pass", "resume"]).nullable(),
  /** The recruiter's latest good example or not a fit on this person for this role. */
  recruiterVerdict: z.enum(["good_example", "not_fit"]).nullable().optional(),
  decisionReason: RecruitingCandidateConsiderationSchema.shape.source.shape.quote.nullable(),
  decisionAt: RecruitingCandidateConsiderationSchema.shape.source.shape.createdAt.nullable(),
  revision: z.number().int().nonnegative(),
  discoveryCount: z.number().int().nonnegative(),
  firstDiscoveredAt: IsoDate.nullable(),
  lastDiscoveredAt: IsoDate.nullable(),
});
export type RecruitingCandidate = z.infer<typeof RecruitingCandidateSchema>;
/** The role directory record contains the scoped Role memory section. */
export function roleDetailPath(roleId: string) {
  return `/app?view=roles&detail=${encodeURIComponent(roleId)}`;
}

/** Conversation permalink opened by a native role_link card. */
export function roleChatPath(groupId: string, messageId?: string) {
  return `/app/g/${encodeURIComponent(groupId)}${messageId ? `?m=${encodeURIComponent(messageId)}` : ""}`;
}

const RoleReportReferences = z.strictObject({
  roleId: RecruitingId,
  roleRevisionId: RecruitingId,
  groupId: RecruitingId,
  threadId: RecruitingId,
  roleChatLinks: z.strictObject({
    publishedReport: z.string().optional(),
    latestReply: z.string().optional(),
  }).optional(),
  publishedMessageId: RecruitingId.optional(),
  replyMessageId: RecruitingId.optional(),
});
export type RoleReportReferences = z.infer<typeof RoleReportReferences>;

export const OriginalRoleReportSchema = z.strictObject({
  references: RoleReportReferences,
  latestPublishedReport: z.strictObject({
    messageId: RecruitingId,
    result: z.lazy(() => RecruitingCandidateSubsetResultSchema),
  }).optional(),
  latestRoleReply: z.strictObject({ messageId: RecruitingId, text: z.string() }).optional(),
});

export const ListRecruitingCandidatesOutput = z.strictObject({
  originalRoleReport: OriginalRoleReportSchema.optional(),
  reportReferences: RoleReportReferences.optional(),
  sortAvailability: z.strictObject({ rank: z.boolean(), tier: z.boolean(), score: z.boolean() }),
  crmTarget: z
    .strictObject({ bindingEffectId: RecruitingId.nullable(), target: RecruitingCrmTargetSchema })
    .nullable(),
  roleId: RecruitingId,
  roleRevisionId: RecruitingId,
  items: z.array(RecruitingCandidateSchema),
  nextCursor: Text.nullable(),
  total: z.number().int().nonnegative(),
  counts: z.strictObject({
    sourceRows: z.number().int().nonnegative(),
    candidates: z.number().int().nonnegative(),
    identifiedCandidates: z.number().int().nonnegative(),
    shortlisted: z.number().int().nonnegative(),
  }),
  people: RolePeopleCountsSchema.optional(),
  /**
   * The role's searches, oldest first, when it has more than one; `search` is the one listed.
   * `people`: saved people first found in it; `counted`: of them, the ones the current find-N
   * request counts (P5), so the tabs add up to the page header's count (prod 12-20: "19 counted"
   * above tabs of 23 and 7 people with nothing saying which of them counted).
   */
  searches: z
    .array(
      z.strictObject({
        id: RecruitingId,
        startedAt: z.iso.datetime(),
        people: z.number().int().nonnegative(),
        counted: z.number().int().nonnegative().optional(),
      }),
    )
    .optional(),
  search: RecruitingId.nullable().optional(),
});
export type ListRecruitingCandidatesOutput = z.infer<typeof ListRecruitingCandidatesOutput>;
/** One merged person per row: search result and/or the role's CRM contact. */
export const RecruitingRoleCandidatesInputFields = {
  threadId: RecruitingId,
  limit: z.number().int().min(1).max(100).optional(),
  cursor: Text.optional(),
  sort: z.enum(["score", "rank", "name", "recent", "ranking"]).optional(),
  rankingGroup: RecruitingCandidateRankingGroupSchema.optional(),
  query: z.string().max(240).optional(),
  shortlistedOnly: z.boolean().optional(),
  /**
   * Only these saved people, as the account's live change stream names them, so an open screen
   * reads just the person a save changed instead of the whole list (user 12-10: each saved person
   * streams to the page). Sourced rows only; the CRM side is not read.
   */
  candidateKeys: z.array(RecruitingId).min(1).max(50).optional(),
};
export const RecruitingCrmProfileSchema = z.object({
  history: z.json(),
  summary: z.string(),
  skills: z.array(z.string()),
  sources: z.array(
    z.object({
      id: z.uuid(),
      company: z.string().nullable(),
      title: z.string().nullable(),
      location: z.string().nullable(),
      syncedAt: z.string(),
    }),
  ),
});
export const RecruitingRoleCandidateSchema = z.strictObject({
  ...CandidateEmailEvidence,
  key: Text,
  name: z.string().nullable(),
  title: z.string().nullable(),
  location: z.string().nullable(),
  email: z.string().nullable(),
  linkedinUrl: z.string().nullable(),
  sourced: z
    .strictObject({
      candidateKey: RecruitingId,
      contactLookup: ContactLookupStatus.optional(),
      origin: z.literal("recruiter_outreach").optional(),
      /** A search returned this person; false for a contact saved without one (stage test contacts). */
      discovered: z.boolean().optional(),
      qualification: RecruitingCandidateQualificationSchema.optional(),
      ranking: RecruitingCandidateRankingSchema.optional(),
      savedProfile: RecruitingSavedProfileSchema.nullable().optional(),
      score: z.number().nullable(),
      rank: z.number().nullable(),
      tier: z.string().nullable(),
      matchSummary: z.string().nullable(),
      criteria: z.array(
        z.strictObject({
          label: Text,
          status: z.enum(["match", "miss", "unclear"]),
          evidence: z.string().nullable(),
        }),
      ),
    })
    .nullable(),
  crm: z
    .strictObject({
      serverId: RecruitingId,
      organizationId: z.uuid(),
      candidateId: z.uuid(),
      stage: z.string().nullable(),
      contactStatus: z.string(),
      outreachStatus: z.string(),
      phone: z.string().nullable().optional(),
      company: z.string().nullable().optional(),
      profile: RecruitingCrmProfileSchema.optional(),
      interest: z.string().nullable().optional(),
      reviewed: z.boolean().nullable().optional(),
      lastReplyAt: IsoDate.nullable().optional(),
      resumeReceived: z.boolean().nullable().optional(),
    })
    .nullable(),
  shortlisted: z.boolean(),
  shortlistedAt: IsoDate.nullable(),
});
export type RecruitingRoleCandidate = z.infer<typeof RecruitingRoleCandidateSchema>;
export const RecruitingRoleCandidatesOutputSchema = z.strictObject({
  /** The role these rows belong to, so a screen can tell its own role's live changes. */
  roleId: RecruitingId.optional(),
  reportReferences: RoleReportReferences.optional(),
  items: z.array(RecruitingRoleCandidateSchema),
  nextCursor: Text.nullable(),
  total: z.number().int().nonnegative().nullable(),
  /** `shortlisted` (search results) and `replied` always; plus one count per CRM outreachStatus. */
  counts: z
    .object({
      shortlisted: z.number().int().nonnegative(),
      replied: z.number().int().nonnegative(),
    })
    .catchall(z.number().int().nonnegative()),
  crmStatus: z.enum(["ok", "not_bound", "unavailable"]),
  crmErrorCode: z.enum(["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"]).optional(),
  /** Readability is not completeness: absent/false means CRM counts are observed partial data. */
  crmCountsComplete: z.boolean().optional(),
});
export type RecruitingRoleCandidatesOutput = z.infer<typeof RecruitingRoleCandidatesOutputSchema>;

export const SetRecruitingCandidateShortlistInput = z.strictObject({
  threadId: RecruitingId,
  roleId: RecruitingId,
  candidateKey: RecruitingId,
  expectedRevision: z.number().int().nonnegative(),
  shortlisted: z.boolean(),
});
export type SetRecruitingCandidateShortlistInput = z.infer<
  typeof SetRecruitingCandidateShortlistInput
>;
export const SetRecruitingCandidateShortlistOutput = z.strictObject({
  roleId: RecruitingId,
  candidateKey: RecruitingId,
  shortlisted: z.boolean(),
  revision: z.number().int().nonnegative(),
});
export type SetRecruitingCandidateShortlistOutput = z.infer<
  typeof SetRecruitingCandidateShortlistOutput
>;
export const RecruitingShortlistToolInputSchema = SetRecruitingCandidateShortlistInput.omit({
  threadId: true,
}).extend({ expectedRoleRevision: Revision });
/** The agent's shortlist call: one person (candidateKey with its expectedRevision) or any set (candidateKeys). */
export const RecruitingShortlistAgentInputSchema = z.strictObject({
  roleId: RecruitingId,
  expectedRoleRevision: Revision,
  shortlisted: z.boolean(),
  candidateKey: RecruitingId.optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  candidateKeys: z.array(RecruitingId).min(1).max(500).optional(),
});
export const RecruitingShortlistToolResultSchema = SetRecruitingCandidateShortlistOutput.extend({
  kind: z.literal("saved"),
});
export const ListRecruitingCandidateSourcesInput = z.strictObject({
  roleId: RecruitingId,
  candidateKey: RecruitingId,
  cursor: Text.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type ListRecruitingCandidateSourcesInput = z.infer<
  typeof ListRecruitingCandidateSourcesInput
>;
const RecruitingAccountToolReadSchema = z.strictObject({
  roleId: RecruitingId.optional(),
  since: z.iso.datetime().optional(),
  cursor: Text.optional(),
  itemCursor: Text.max(10000).optional(),
  campaignId: RecruitingId.optional(),
  campaignServerId: RecruitingId.optional(),
  campaignLeadCursor: Text.max(10000).optional(),
  // Pages hold at most 50; a larger ask reads the first 50 and pages on, instead of failing.
  limit: z.number().int().min(1).max(100).optional(),
});
const RecruitingCandidateSubsetScopeSchema = z.strictObject({
  operation: z.literal("subset"),
  roleId: RecruitingId,
  roleRevisionId: RecruitingId,
  round: z.number().int().positive().optional(),
  criterion: Text.describe("The recruiter's evidence question for this population."),
});
const RecruitingSubsetPeople = z.array(
  RecruitingCandidateSchema.pick({ candidateKey: true, name: true }),
);
export const RecruitingCandidateSubsetResultSchema = RecruitingCandidateSubsetScopeSchema.extend({
  populationCount: z.number().int().nonnegative(),
  members: RecruitingSubsetPeople,
  otherReviewed: RecruitingSubsetPeople,
  unresolvedKeys: z.array(RecruitingId),
  complete: z.boolean(),
  count: z.number().int().nonnegative().nullable(),
}).refine((receipt) => {
  const keys = [
    ...receipt.members.map((person) => person.candidateKey),
    ...receipt.otherReviewed.map((person) => person.candidateKey),
    ...receipt.unresolvedKeys,
  ];
  return (
    receipt.populationCount === keys.length &&
    new Set(keys).size === keys.length &&
    receipt.complete === (receipt.unresolvedKeys.length === 0) &&
    receipt.count === (receipt.complete ? receipt.members.length : null)
  );
}, "Candidate subset identities, coverage and counts must agree.");
export type RecruitingCandidateSubsetResult = z.infer<typeof RecruitingCandidateSubsetResultSchema>;

/** A person's tabs a card can open; each is the drawer view of the same name in the web app. */
export const RECRUITING_PERSON_TABS = ["profile", "emails", "interview", "notes", "resume"] as const;
/** A role's own pages, by the names the recruiter sees in the role's navigation. */
export const RECRUITING_ROLE_PAGES = ["chat", "candidates", "brief", "sent", "interview"] as const;

export const RECHECK_SEARCH_BATCH = 20;
export const RECHECK_SEARCH_GUIDANCE = `Search requires saved LinkedIn candidateKeys (linkedin:/in/...). Re-read this role's keys with list (brief:true). Split searches into batches of 1–${RECHECK_SEARCH_BATCH}.`;
export const RecheckSearchKeysSchema = z
  .array(z.string().regex(/^linkedin:\/in\/\s*[^/\s][^/]*$/))
  .min(1)
  .max(RECHECK_SEARCH_BATCH);

export const RecruitingTodayInput = z.strictObject({
  roleId: RecruitingId.optional(),
  replyCursor: z.string().min(1).max(1600).optional(),
});
export type RecruitingTodayInput = z.infer<typeof RecruitingTodayInput>;

export const RecruitingCandidatesToolInputSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("latest_report"), roleId: RecruitingId.optional() }),
  // What waits on the recruiter across roles: the Today list Home shows (read only).
  RecruitingTodayInput.extend({ operation: z.literal("today") }),
  // The role's current find-N request: the server's count and the people behind it.
  z.strictObject({
    operation: z.literal("request_state"),
    roleId: RecruitingId.optional(),
    detail: z.enum(["concise", "detailed"]).optional()
      .describe("concise: counts and counted people not in chat; detailed: plus all counted and pending people."),
  }),
  ListRecruitingCandidatesInput.pick({ query: true, cursor: true, sort: true, state: true, kind: true, shownInChat: true, counted: true }).extend({
    operation: z.literal("list"),
    limit: z.number().int().min(1).max(200).optional(),
    /** One short line per person (key, name, grade, what the recruiter saw), 200 a page. */
    brief: z.boolean().optional(),
    /** A numbered page of `limit` people (full rows: at most 6), for jumping back and forth. */
    page: z.number().int().min(1).max(600).optional(),
    /** In Kruit's conversation: post this page to the recruiter in the round's list lines. */
    show: z.boolean().optional(),
    // Any role of the account by its id; unnamed, a role conversation reads its own role.
    roleId: RecruitingId.optional(),
  }),
  RecruitingCandidateSubsetScopeSchema.extend({
    show: z
      .boolean()
      .optional()
      .describe("Post this result in the recruiter’s conversation."),
    matchedKeys: z
      .array(RecruitingId)
      .describe("People whose reviewed evidence establishes the criterion."),
    otherKeys: z
      .array(RecruitingId)
      .describe(
        "Reviewed people whose records don't establish it; omit unread or unresolved people.",
      ),
  }),
  ListRecruitingCandidateSourcesInput.extend({
    operation: z.literal("sources"),
    /** Several people in one read, in place of candidateKey. */
    candidateKey: RecruitingId.optional(),
    candidateKeys: z.array(RecruitingId).min(1).max(1000).optional(),
    // As for list: a named role of the account, else the conversation's own role.
    roleId: RecruitingId.optional(),
  }),
  // A named roleId resolves in that role of the account, else the conversation's own role
  // (staging 11-16: two resolves of named people were refused for carrying one). A limit is
  // ignored (staging 11-27: refused for one, and the retry cost 34 s).
  z.strictObject({
    operation: z.literal("resolve"),
    nameOrEmail: Text.max(240),
    roleId: RecruitingId.optional(),
    // Across roles: only these roles (12-15 PM review E06: an answer about two named roles
    // also described the person in a third, which the all-roles read had returned).
    roleIds: z.array(RecruitingId).optional(),
    limit: z.number().optional(),
  }),
  // As for list: a role conversation always reads its own role.
  // An earlier round by number: "are the people I turned down marked?" is about round 1.
  z.strictObject({
    operation: z.literal("round"),
    round: z.number().int().min(1).optional(),
    roleId: RecruitingId.optional(),
  }),
  z.strictObject({ operation: z.literal("recheck_outdated") }),
  // The recruiter's re-check (P3): these people are judged again on the role's latest
  // requirements. As for resolve, a roleId the agent adds is ignored.
  z.strictObject({
    operation: z.literal("recheck"),
    evidence: Text.optional().describe(
      "Source or evidence the recruiter supplied for these people.",
    ),
    candidateKeys: z.array(RecruitingId).min(1).max(1000).describe(
      `New evidence or missing saved profiles require search unless preferencesOnly is true. ${RECHECK_SEARCH_GUIDANCE}`,
    ),
    preferencesOnly: z.literal(true).optional(),
    roleId: RecruitingId.optional(),
  }).refine(
    (input) => !input.evidence || input.preferencesOnly || RecheckSearchKeysSchema.safeParse(input.candidateKeys).success,
    { path: ["candidateKeys"], message: RECHECK_SEARCH_GUIDANCE },
  ),
  z.strictObject({
    operation: z.literal("mail_history"),
    email: z.email(),
    cursor: RecruitingId.optional(),
  }),
  RecruitingAccountToolReadSchema.extend({ operation: z.literal("replies") }),
  RecruitingAccountToolReadSchema.extend({
    operation: z.literal("roles"),
    /** In Kruit's conversation: the roles your answer is about, each shown as its card that opens it. */
    show: z.array(RecruitingId).min(1).max(10).optional(),
    /** A job link or words of a role's title: only the open roles it finds, as the search box finds them. */
    query: Text.max(240).optional(),
  }),
  RecruitingAccountToolReadSchema.extend({ operation: z.literal("interviews") }),
  z.strictObject({
    operation: z.literal("directory"),
    roleId: RecruitingId.optional(),
    itemCursor: Text.optional(),
    detail: z.enum(["concise", "detailed"]).optional()
      .describe("detailed adds saved profiles and evidence"),
  }),
  RecruitingAccountToolReadSchema.extend({ operation: z.literal("shortlist") }),
  RecruitingAccountToolReadSchema.extend({ operation: z.literal("sequences") }),
  // What changed on each role in a window ("what's new since yesterday"), read live each time.
  z.strictObject({
    operation: z.literal("activity"),
    since: z.iso.datetime({ offset: true }),
    until: z.iso.datetime({ offset: true }).optional(),
    roleId: RecruitingId.optional(),
  }),
  // Cards that open the named people in their role at one tab, as role cards open roles.
  z.strictObject({
    operation: z.literal("open"),
    items: z
      .array(
        z.strictObject({
          roleId: RecruitingId,
          /** "sourced:<key>" or "crm:<id>", as the read returned it; a bare key is a sourced one. */
          candidateKey: RecruitingId,
          name: Text.max(240),
          tab: z.enum(RECRUITING_PERSON_TABS),
        }),
      )
      .min(1)
      .max(10),
  }),
  // Cards that open a role at one of its pages, as the role's navigation does.
  z.strictObject({
    operation: z.literal("open_page"),
    items: z
      .array(z.strictObject({ roleId: RecruitingId, page: z.enum(RECRUITING_ROLE_PAGES) }))
      .min(1)
      .max(10),
  }),
  // The Contacts page's people, across roles: who was never emailed, or never replied.
  z.strictObject({
    operation: z.literal("contacts"),
    roleId: RecruitingId.optional(),
    /** The Contacts page's search box: name, title, company or location contains this. */
    query: Text.max(200).optional(),
    contacted: z.boolean().optional(),
    replied: z.boolean().optional(),
    /** Exactly these people, by the personKey a contacts read returned. */
    personKeys: z.array(z.string().min(1).max(600)).min(1).max(5000).optional(),
    /** Post the matching people (every page) to the chat as the Contacts page's CSV export. */
    export: z.boolean().optional(),
    /** With roleId and export: the client hand-off file for these role candidateKeys, or "counted". */
    forClient: z.union([z.array(RecruitingId).min(1).max(5000), z.literal("counted")]).optional(),
    cursor: z
      .string()
      .regex(/^\d{1,7}$/)
      .optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
]);
export type RecruitingCandidatesToolInput = z.infer<typeof RecruitingCandidatesToolInputSchema>;

/** The Contacts page's Export from chat: the same people filter, posted as a CSV file. */
export const RecruitingExportPeopleInputSchema = z.strictObject({
  roleId: RecruitingId.optional(),
  /** With roleId: the client hand-off file for these role candidateKeys, or "counted", instead of Contacts. */
  forClient: z.union([z.array(RecruitingId).min(1).max(5000), z.literal("counted")]).optional(),
  personKeys: z.array(z.string().min(1).max(600)).min(1).max(5000).optional(),
  query: Text.max(200).optional(),
  contacted: z.boolean().optional(),
  replied: z.boolean().optional(),
});

export const ListRecruitingCandidateSourcesOutput = z.strictObject({
  roleId: RecruitingId,
  roleRevisionId: RecruitingId,
  candidateKey: RecruitingId,
  items: z.array(RecruitingCandidateSourceSchema),
  /** The same role assessment fields shown in Results, separate from the historical source rows. */
  roleAssessment: RecruitingCandidateReportSchema.shape.fields.optional(),
  /** The person's saved public profile, as the candidate drawer shows it. */
  savedProfile: RecruitingSavedProfileSchema.optional(),
  nextCursor: Text.nullable(),
  total: z.number().int().nonnegative(),
});
export type ListRecruitingCandidateSourcesOutput = z.infer<
  typeof ListRecruitingCandidateSourcesOutput
>;

/** Editable outreach output only; native artifacts/history own persistence, never sending state. */
export const RecruitingOutreachSequenceSchema = z.strictObject({
  kind: z.literal("wekruit.outreach-sequence"),
  version: z.literal(1),
  roleTitle: Text,
  recipients: z
    .array(
      z.strictObject({
        name: Text,
        linkedinUrl: z.httpUrl().nullable(),
        email: z.email().nullable(),
        steps: z
          .array(
            z.strictObject({
              subject: z.string(),
              body: z.string(),
              dayOffset: z.number().int().nonnegative().nullable(),
            }),
          )
          .min(1),
      }),
    )
    .min(1),
  revisesArtifactId: RecruitingId.optional(),
});
export type RecruitingOutreachSequence = z.infer<typeof RecruitingOutreachSequenceSchema>;

/** Read-only presentation of retained provider receipts; never a send or booking command. */
const CorrespondenceOriginFields = {
  /** Provider identity evidence only; never inferred from subject or participants. */
  providerThreadId: z.string().nullable().optional(),
  campaignId: z.string().nullable().optional(),
  eaccount: z.string().nullable().optional(),
  sourceId: Id.max(200),
  providerMessageId: Id.max(1600),
  savedRead: z
    // No message for a read a candidate's reply woke: nobody wrote one.
    .strictObject({
      messageId: Id.max(200).nullable(),
      linkedRunId: Id.max(200),
      effectId: Id.max(200),
    })
    .nullable(),
};
const CorrespondenceCrmContext = z
  .strictObject({
    serverRevision: Revision,
    organizationId: z.uuid(),
    crmRoleId: z.uuid(),
    candidateId: z.uuid(),
    threadId: z.string().nullable(),
    campaignId: z.string().nullable().optional(),
    direction: z.enum(["sent", "received", "manual"]).nullable(),
    eaccount: z.string().nullable().optional(),
  })
  .optional();
export const RecruitingCorrespondenceReferenceSchema = z
  .strictObject({
    ...CorrespondenceOriginFields,
    crm: CorrespondenceCrmContext,
    threadId: Id.max(200),
    roleId: RecruitingId.max(200),
    emailId: Id.max(1600),
    sourceName: z.string().max(160),
    sender: z.string().max(320).nullable(),
    subject: z.string().max(1000),
    date: IsoDate.nullable(),
    snippet: z.boolean(),
  })
  .refine(
    (value) => JSON.stringify(value).length <= 4096,
    "Email reference exceeds 4096 characters",
  );
export type RecruitingCorrespondenceReference = z.infer<
  typeof RecruitingCorrespondenceReferenceSchema
>;

const ChatContextText = Text.max(200);
export const RecruitingCandidateSelectionSchema = z.strictObject({
  roleId: RecruitingId,
  candidateKeys: z.array(RecruitingId).min(1).max(1000).refine(keys => new Set(keys).size === keys.length),
});
export type RecruitingCandidateSelection = z.infer<typeof RecruitingCandidateSelectionSchema>;

/** Bounded workbench selection a role chat turn carries; never evidence or authorization. */
export const RecruitingChatContextSchema = z
  .strictObject({
    selection: RecruitingCandidateSelectionSchema.optional(),
    materialReview: z.strictObject({
      action: z.literal("review_resume"),
      roleId: RecruitingId,
      candidateKey: RecruitingId,
      materialReceiptId: Id,
    }).optional(),
    schedulingPlanId: Id.max(200).optional(),
    roleTitle: ChatContextText.optional(),
    contact: z
      .strictObject({ name: ChatContextText, reference: RecruitingId.optional(), intent: z.literal("email_draft").optional() })
      .optional(),
  })
  .refine(
    value => !value.selection || !(value.contact || value.materialReview || value.schedulingPlanId),
    "A candidate selection cannot include another workbench target",
  )
  .refine(
    (value) => value.selection || value.roleTitle || value.contact || value.schedulingPlanId || value.materialReview,
    "Chat context is empty",
  )
  .refine(
    value => !value.materialReview || !value.contact?.reference || value.contact.reference === value.materialReview.candidateKey,
    "The selected contact and material must belong to the same candidate",
  );
export type RecruitingChatContext = z.infer<typeof RecruitingChatContextSchema>;

/** Opaque token for offset-paged reads; callers pass back the previous page's `nextCursor` unchanged. */
export const RecruitingOffsetCursorSchema = z
  .string()
  .regex(/^(0|[1-9]\d{0,6})$/)
  .refine((value) => Number(value) <= 1_000_000);
export const RecruitingCorrespondenceInputPage = {
  /** Inbox emails (default 50) or contacts (default 200) per page. */
  limit: z.number().int().min(1).max(200).optional(),
  cursor: RecruitingOffsetCursorSchema.optional(),
};
/**
 * The role's bound Instantly campaign, read live through the assigned connection. Statuses are the
 * provider's integers: campaign 0 draft, 1 active, 2 paused, 3 completed; lead 1 active, 2 paused,
 * 3 completed, -1 bounced, -2 unsubscribed.
 */
/** Observed provider fields only; null entries/fields denote unavailable or malformed data. */
export const RecruitingCampaignDetailsSchema = z.strictObject({
  schedules: z
    .array(
      z
        .strictObject({
          name: z.string().nullable(),
          from: z.string().nullable(),
          to: z.string().nullable(),
          timezone: z.string().nullable(),
          days: z.record(z.string(), z.boolean()).nullable(),
        })
        .nullable(),
    )
    .nullable(),
  sequences: z
    .array(
      z
        .strictObject({
          steps: z
            .array(
              z
                .strictObject({
                  type: z.string().nullable(),
                  delay: z.number().nonnegative().nullable(),
                  delayUnit: z.string().nullable(),
                  variants: z
                    .array(
                      z
                        .strictObject({
                          subject: z.string().nullable(),
                          body: z.string().nullable(),
                        })
                        .nullable(),
                    )
                    .nullable(),
                })
                .nullable(),
            )
            .nullable(),
        })
        .nullable(),
    )
    .nullable(),
});
export type RecruitingCampaignDetails = z.infer<typeof RecruitingCampaignDetailsSchema>;

export const RecruitingRoleCampaignSchema = z.strictObject({
  sourceRevision: z.number().int().nonnegative().optional(),
  campaignObservedAt: IsoDate.optional(),
  sourceKind: z.enum(["crm", "native"]).optional(),
  observations: z
    .strictObject({
      total: z.number().int().nonnegative(),
      contacted: z.number().int().nonnegative().nullable(),
      active: z.number().int().nonnegative().nullable(),
      opened: z.number().int().nonnegative().nullable(),
      replied: z.number().int().nonnegative().nullable(),
      interested: z.number().int().nonnegative().nullable(),
      bounced: z.number().int().nonnegative().nullable(),
      /** When the mail service's interest marks behind `interested` were read. */
      interestObservedAt: IsoDate.optional(),
    })
    .optional(),
  nextLeadCursor: z.string().nullable().optional(),
  stats: z
    .strictObject({
      sent: z.number().int().nonnegative().nullable(),
      opened: z.number().int().nonnegative().nullable(),
      replied: z.number().int().nonnegative().nullable(),
    })
    .optional(),
  /** Multiple exact role mappings require an explicit selection from roleCampaigns. */
  selectionRequired: z.boolean().optional(),
  status: z.enum(["none", "unavailable", "ready"]),
  /** The assigned Instantly connection; null when none is assigned to this conversation. */
  serverId: z.string().nullable(),
  campaign: z
    .strictObject({
      id: z.string(),
      name: z.string(),
      eaccount: z.string().nullable(),
      status: z.number().int().nullable(),
      stopOnReply: z.boolean().nullable(),
      /** false: an automatic answer (out of office) leaves the person's follow-ups going. */
      stopOnAutoReply: z.boolean().nullable().optional(),
      createdAt: IsoDate.nullable().optional(),
      observedDetails: RecruitingCampaignDetailsSchema.optional(),
    })
    .nullable(),
  /** Whether the lead page proves a complete, valid list; absent means unknown. */
  leadsComplete: z.boolean().optional(),
  leads: z.array(
    z.strictObject({
      candidateKey: z.string().nullable(),
      email: z.string(),
      status: z.number().int().nullable(),
      interestStatus: z.number().int().nullable(),
      name: z.string().nullable().optional(),
      company: z.string().nullable().optional(),
      openCount: z.number().int().nonnegative().nullable().optional(),
      clickCount: z.number().int().nonnegative().nullable().optional(),
      replyCount: z.number().int().nonnegative().nullable().optional(),
      /** When the campaign last emailed this person; null while they wait for their first email. */
      contactedAt: IsoDate.nullable().optional(),
    }),
  ),
  /** When people waiting in a sending campaign get their first email: "now" or e.g. "Fri Nov 13 09:00 America/Chicago". */
  queuedFirstEmail: z.string().max(100).optional(),
  /** Why the mail service is not sending people still waiting, in its own words. */
  notSendingBecause: z.string().max(300).optional(),
});
export type RecruitingRoleCampaign = z.infer<typeof RecruitingRoleCampaignSchema>;

export const RecruitingCandidateHistorySchema = z.strictObject({
  id: Id,
  candidateKey: RecruitingId,
  at: IsoDate,
  label: z.string().min(1).max(200),
  before: z.string().nullable(),
  after: z.string().nullable(),
});

/**
 * An interview's state as the recruiter sees it: a saved plan not yet
 * booked, a booking waiting on the host, booked, moved to another time, cancelled, or a booking
 * whose outcome failed or is unknown.
 */
export const RecruitingInterviewStatusSchema = z.enum([
  "planned",
  "pending",
  "booked",
  "rescheduled",
  "cancelled",
  "failed",
  "uncertain",
]);
export type RecruitingInterviewStatus = z.infer<typeof RecruitingInterviewStatusSchema>;
const PROVIDER_INTERVIEW_STATUS: Record<string, RecruitingInterviewStatus> = {
  // Google Calendar event status
  confirmed: "booked",
  tentative: "booked",
  cancelled: "cancelled",
};
/** Google Calendar's own status code for an event, in the product's interview states. */
export function recruitingInterviewStatus(value: unknown): RecruitingInterviewStatus | null {
  if (typeof value !== "string") return null;
  const status = value.toLowerCase();
  const known = RecruitingInterviewStatusSchema.safeParse(status);
  return known.success ? known.data : (PROVIDER_INTERVIEW_STATUS[status] ?? null);
}

/** Only a Google Meet room, never a calendar page, credentials or an emulator link. */
export function isGoogleMeetUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const url = URL.parse(value);
  return !!url && !url.username && !url.password && url.origin === "https://meet.google.com" &&
    /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/.test(url.pathname);
}

/** An event's video link as Google's calendar reports it: `conferenceUrl` on a write,
 * `conferenceData.videoEntryPoint.uri` on an event read. */
export function googleEventMeetLink(event: unknown): string | undefined {
  const row = event && typeof event === "object" ? (event as Record<string, unknown>) : {};
  if (typeof row.conferenceUrl === "string") return row.conferenceUrl;
  const data = row.conferenceData as { videoEntryPoint?: { uri?: unknown } } | undefined;
  const uri = data?.videoEntryPoint?.uri;
  return typeof uri === "string" ? uri : undefined;
}

export const RecruitingCorrespondenceSchema = z.strictObject({
  outboundWork: z.array(z.object({
    id: z.string(), messageId: Id.optional(), recipient: z.string(), subject: z.string().nullable(), at: IsoDate,
    state: z.enum(["requested", "draft", "approval", "approved", "queued", "sent", "contacted", "closed", "not_sent", "unconfirmed"]),
  })).optional(),
  history: z.array(RecruitingCandidateHistorySchema).optional(),
  /** Actual reply failures/uncertainty, not a confirmation-to-booking association. */
  operations: z
    .array(
      z.strictObject({
        id: Id,
        kind: z.literal("reply"),
        outcome: z.enum(["failed", "uncertain"]),
        checkedAt: IsoDate,
        sourceName: z.string(),
        sourceId: Id,
        providerMessageId: Id,
      }),
    )
    .optional(),
  roleId: RecruitingId.nullable(),
  status: z.enum(["not_checked", "ready", "empty", "unsupported", "failed"]),
  checkedAt: IsoDate.nullable(),
  connectionChanged: z.boolean(),
  connections: z.array(
    z.strictObject({
      name: z.string(),
      status: z.enum(["configured", "needs_connection", "needs_access", "disabled", "unavailable"]),
      /** The account was connected before and its sign-in expired. */
      reconnect: z.literal(true).optional(),
      checkIssue: z
        .strictObject({ status: z.enum(["failed", "unsupported"]), checkedAt: IsoDate })
        .nullable(),
    }),
  ),
  emails: z.array(
    z
      .strictObject({
        id: Id,
        sourceName: z.string(),
        ...CorrespondenceOriginFields,
        /** The mail provider identified an autoresponder. */
        automaticReply: z.literal(true).optional(),
        /** Imported history is evidence, never authority to replay a provider operation. */
        imported: z.literal(true).optional(),
        candidateKey: RecruitingId.optional(),
        /** Provider file names, even before a résumé is downloaded into artifacts. */
        receivedFiles: z
          .array(z.strictObject({ name: z.string(), mimeType: z.string().optional() }))
          .optional(),
        /** Gmail's own original ID, when it identifies the original of a forward. */
        originalProviderMessageId: Id.optional(),
        attachments: z
          .array(
            z.strictObject({
              id: Id,
              name: z.string(),
              mimeType: z.string(),
              size: z.number().int().min(0),
            }),
          )
          .optional(),
        direction: z.enum(["sent", "received", "manual"]).nullable().optional(),
        /** Optional provider observations, never application viewed-by state or current totals. */
        unread: z.boolean().nullable().optional(),
        leadId: z.uuid().nullable().optional(),
        /** Provider-supplied step text; not an inferred stable step ID. */
        step: z.string().nullable().optional(),
        observedAt: IsoDate.optional(),
        crm: CorrespondenceCrmContext,
        sender: z.string().nullable(),
        recipients: z.array(z.string()),
        cc: z.array(z.string()).optional(),
        bcc: z.array(z.string()).optional(),
        subject: z.string(),
        body: z.string(),
        snippet: z.boolean(),
        date: IsoDate.nullable(),
        url: z.httpUrl().nullable(),
      })
      .transform((email) => {
        // Provider list previews carry an agent instruction; presentation keeps only the preview fact.
        const body = email.body.replace(
          /\[truncated — use get_email for full content\](\s*)$/u,
          "$1",
        );
        return body === email.body ? email : { ...email, body, snippet: true };
      }),
  ),
  events: z.array(
    z.strictObject({
      id: Id,
      roleAssociation: z.enum(["contact", "booking"]).optional(),
      /** The role's saved candidate this event is with, when a guest or the plan identifies them. */
      candidateKey: RecruitingId.optional(),
      /** The address this role's booking invited its candidate by, saved in the role or not. */
      candidateEmail: z.string().optional(),
      kind: z.enum(["event", "availability"]),
      title: z.string().nullable(),
      start: IsoDate,
      end: IsoDate.nullable(),
      timeZone: z.string().nullable(),
      attendees: z.array(z.string()),
      attendeeResponses: z.array(z.object({
        email: z.string(),
        status: z.enum(["needsAction", "tentative", "accepted", "declined"]),
      })).optional(),
      status: RecruitingInterviewStatusSchema.nullable(),
      conferenceUrl: z.string().refine(isGoogleMeetUrl).optional(),
      location: z.string().nullable(),
      url: z.httpUrl().nullable(),
    }),
  ),
  contacts: z.array(
    z.strictObject({
      candidateKey: RecruitingId,
      imported: z.literal(true).optional(),
      linkedinUrl: z.httpUrl().nullable(),
      emails: z.array(
        z.strictObject({
          address: z.email(),
          status: z.string().nullable(),
          /** work or personal, as the source said; absent on older and imported records. */
          type: z.enum(["work", "personal"]).nullable().optional(),
          /** The person published it on their own profile; otherwise a lookup found it. */
          origin: z.literal("profile").optional(),
          owner: EmailOwnerSchema.optional(),
          notice: EmailNoticeSchema.optional(),
        }),
      ),
      phones: z.array(z.strictObject({ number: z.string(), type: z.string().nullable() })),
      source: z.string(),
      checkedAt: IsoDate,
    }),
  ),
  /** Sources that could not fully contribute to the interview view, independent of pagination. */
  incompleteInterviewSources: z.array(z.enum(["role_contacts", "interview_records"])).optional(),
  partial: z.boolean(),
  /** Next inbox email or contact page; null on the last page and for interview views. */
  nextCursor: z.string().nullable(),
});
export type RecruitingCorrespondence = z.infer<typeof RecruitingCorrespondenceSchema>;

/** Immutable records retained by an authenticated backoffice import, not provider execution. */
export const RecruitingHistoryImportSchema = RecruitingCorrespondenceSchema.pick({
  emails: true,
  events: true,
  contacts: true,
  history: true,
}).extend({
  version: z.literal(1),
  roleId: RecruitingId,
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  importedAt: IsoDate,
});

/** One role's Home numbers. `null` means no source reported the number. */
export const RecruitingOverviewRoleSchema = z.strictObject({
  groupId: Id,
  roleId: RecruitingId,
  shortlisted: z.number().int().min(0),
  /** Recorded shortlist dates; unknown historic dates remain null. */
  shortlistedDates: z.array(IsoDate.nullable()),
  /** People the role's stored mail shows were emailed (the Contacts page's last contacted). */
  contacted: z.number().int().min(0).nullable(),
  /** People the role's stored mail shows replied (the Contacts page's last replied). */
  replied: z.number().int().min(0).nullable(),
  /** Campaign leads marked interested or further; null without a complete campaign read. */
  interested: z.number().int().min(0).nullable(),
  /** Some optional source (campaign) could not be read in time. */
  incomplete: z.boolean(),
  /** Future confirmed calendar events from the role's saved checks. */
  bookings: RecruitingCorrespondenceSchema.shape.events,
  bookingUnknown: z.boolean(),
  /** Sources this read has not answered yet; the client keeps its own last numbers for them. */
  unread: z.array(z.enum(["campaign", "calendar"])).optional(),
});
export type RecruitingOverviewRole = z.infer<typeof RecruitingOverviewRoleSchema>;
/** The overview streams one event per role as it is read, then `done`. */
export const RecruitingOverviewEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("role"), role: RecruitingOverviewRoleSchema }),
  /** An active role whose own numbers could not be read. */
  z.strictObject({ kind: z.literal("failed"), groupId: Id }),
  /** Every active role has been reported; roles not reported have no bound role. */
  z.strictObject({ kind: z.literal("done") }),
]);
export type RecruitingOverviewEvent = z.infer<typeof RecruitingOverviewEventSchema>;

/** A retained native operation record, never delivery confirmation or permission to retry. */
export const RecruitingNativeCorrespondenceSchema = z
  .strictObject({
    id: Id,
    roleId: RecruitingId,
    bindingEffectId: Id,
    crmRoleId: z.uuid(),
    candidateId: z.uuid(),
    status: z.enum(["read", "sent_recorded", "scheduled", "unknown"]),
    checkedAt: IsoDate,
    email: RecruitingCorrespondenceSchema.shape.emails.element.nullable(),
  })
  .refine(
    (value) => (value.status === "unknown") === (value.email === null),
    "Only unknown operations have no message record",
  );

const CrmBrowseSource = z.strictObject({
  serverId: Id,
  serverRevision: Revision,
  name: z.string(),
});
const CrmBrowseRole = z.strictObject({
  crmRoleId: z.uuid(),
  clientId: z.uuid(),
  clientLabel: z.string(),
  roleLabel: z.string(),
  summary: z.string().nullable(),
  description: z.string().nullable().optional(),
  jdText: z.string().nullable().optional(),
  jdUrl: z.string().nullable().optional(),
});
const CrmBrowseCursor = z.strictObject({
  p_org: z.uuid(),
  p_candidate: z.uuid(),
  linked_offset: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER - 51),
  unlinked_offset: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER - 51),
});
const CrmRoleMailCursor = z.strictObject({
  p_org: z.uuid(),
  p_role: z.uuid(),
  p_candidate: z.uuid(),
  offset: z.number().int().min(0).max(1_000_000),
});
const CrmMailCursor = z.union([CrmBrowseCursor, CrmRoleMailCursor]);
const CrmBrowseWorkflow = z.enum([
  "waiting_resume",
  "resume_ready",
  "introduced",
  "needs_scheduling",
  "scheduled",
  "awaiting_feedback",
]);
const CrmBrowseImportantStatus = z.enum(["high_signal", ...CrmBrowseWorkflow.options]);
const CrmBrowseCandidate = z.strictObject({
  candidateId: z.uuid(),
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  linkedinUrl: z.string().nullable(),
  location: z.string().nullable(),
  title: z.string().nullable(),
  stage: z.string().nullable(),
  contactStatus: z.string(),
  outreachStatus: z.string(),
  roleSpecId: z.uuid().nullable(),
  legacyClientLabel: z.string(),
  legacyRoleLabel: z.string(),
  /** Present when the connected CRM returns them. */
  interest: z.string().nullable().optional(),
  reviewed: z.boolean().nullable().optional(),
  lastReplyAt: IsoDate.nullable().optional(),
  resumeReceived: z.boolean().nullable().optional(),
  company: z.string().nullable().optional(),
  profile: RecruitingCrmProfileSchema.optional(),
});
const CrmBrowseTracking = z.strictObject({
  roleKey: z.string().min(1),
  clientLabel: z.string(),
  roleLabel: z.string(),
  highSignal: z.boolean(),
  workflowStatus: CrmBrowseWorkflow.nullable(),
  highSignalAt: IsoDate.nullable(),
  statusChangedAt: IsoDate.nullable(),
  updatedAt: IsoDate,
});
const CrmBrowseCampaign = z.strictObject({
  id: Id,
  name: z.string(),
  status: z.number().int().nullable(),
  crmRoleId: z.uuid().nullable(),
  clientId: z.uuid().nullable(),
  syncedAt: IsoDate,
});
const CrmBrowseOutbox = z.array(
  z.strictObject({
    id: z.uuid(),
    body: z.string(),
    status: z.enum(["pending", "processing", "sent", "failed"]),
    polishedBody: z.string().nullable(),
    providerMessageId: z.string().nullable(),
    error: z.string().nullable(),
    createdAt: IsoDate,
    sentAt: IsoDate.nullable(),
  }),
);
const CrmMailItem = z.strictObject({
  campaignId: z.string().nullable().optional(),
  eaccount: z.string().nullable().optional(),
  id: Id,
  providerMessageId: Id,
  threadId: z.string().nullable(),
  direction: z.enum(["sent", "received", "manual"]).nullable(),
  sender: z.string().nullable(),
  recipients: z.array(z.string()),
  subject: z.string().nullable(),
  body: z.string().nullable(),
  date: IsoDate.nullable(),
  partial: z.boolean(),
});
const crmBrowsePinned = { serverId: Id, serverRevision: Revision, organizationId: z.uuid() };
const crmBrowsePage = { limit: z.number().int().min(1).max(50).optional() };
/** Opaque page token for offset-backed CRM reads (the CRM tools page by p_offset); pass back `nextCursor`. */
const crmOffsetPage = {
  offset: z.number().int().min(0).max(1_000_000).optional(),
  cursor: RecruitingOffsetCursorSchema.optional(),
};
const crmNextCursor = { nextCursor: z.string().nullable() };
/** Live authorized CRM reads; these IDs are never local role, group, run or effect IDs. */
export const RecruitingCrmDataInputSchema = z.discriminatedUnion("operation", [
  z
    .object({
      operation: z.literal("memberships"),
      serverId: Id.optional(),
      serverRevision: Revision.optional(),
    })
    .refine(
      (value) => Boolean(value.serverId) === (value.serverRevision !== undefined),
      "Pin both source ID and revision",
    ),
  z.object({ operation: z.literal("roles"), ...crmBrowsePinned }),
  z.object({
    operation: z.literal("presence"),
    ...crmBrowsePinned,
    ...crmBrowsePage,
    candidateIds: z.array(z.uuid()).min(1).max(50),
    crmRoleId: z.uuid().optional(),
  }),
  z.object({
    operation: z.literal("candidates"),
    ...crmBrowsePinned,
    ...crmBrowsePage,
    crmRoleId: z.uuid().optional(),
    query: z.string().max(500).optional(),
    /** Exact stored CRM pipeline stage, e.g. "Interview". */
    stage: Text.max(200).optional(),
    /** Also list people on archived roles; the full CRM copy needs every contact. */
    includeArchived: z.literal(true).optional(),
    /** Organization-wide copy in id order, paged by `after` (keyset, no total). */
    sort: z.literal("id").optional(),
    /** With sort "id": the page after this CRM candidate id. */
    after: z.uuid().optional(),
    ...crmOffsetPage,
  }).refine(
    (value) =>
      value.sort === "id"
        ? !value.crmRoleId && !value.query && !value.stage && !value.offset && !value.cursor
        : value.after === undefined,
    "Paging by id reads the whole organization without role, query, stage or offset",
  ),
  z.object({
    operation: z.literal("important"),
    ...crmBrowsePinned,
    ...crmBrowsePage,
    status: CrmBrowseImportantStatus.optional(),
    ...crmOffsetPage,
  }),
  z.object({
    operation: z.literal("candidateDetails"),
    ...crmBrowsePinned,
    ...crmBrowsePage,
    candidateId: z.uuid(),
    offset: z.number().int().min(0).max(1_000_000).optional(),
  }),
  z.object({
    operation: z.literal("roleCampaigns"),
    campaignId: Id.optional(),
    ...crmBrowsePinned,
    ...crmBrowsePage,
    crmRoleId: z.uuid(),
    ...crmOffsetPage,
  }),
  z.object({
    operation: z.literal("mail"),
    ...crmBrowsePinned,
    ...crmBrowsePage,
    candidateId: z.uuid(),
    crmRoleId: z.uuid().optional(),
    cursor: CrmMailCursor.optional(),
  }),
  z.object({
    operation: z.literal("roleMail"),
    ...crmBrowsePinned,
    ...crmBrowsePage,
    crmRoleId: z.uuid(),
    ...crmOffsetPage,
  }),
  /** Saved sequence numbers for listed people, from the last CRM sync. */
  z.object({
    operation: z.literal("sequenceStats"),
    ...crmBrowsePinned,
    candidateIds: z.array(z.uuid()).min(1).max(100),
  }),
  /** Saved sequences that are not linked to any role, from the last CRM sync. */
  z.object({
    operation: z.literal("unassignedSequences"),
    ...crmBrowsePinned,
  }),
  /** Every stored outreach campaign of the organization, including ones with no role. */
  z.object({
    operation: z.literal("campaigns"),
    ...crmBrowsePinned,
    ...crmBrowsePage,
    ...crmOffsetPage,
  }),
  /** One stored campaign's lead stats. */
  z.object({
    operation: z.literal("campaignLeads"),
    ...crmBrowsePinned,
    ...crmBrowsePage,
    /** null reads the leads whose campaign no longer exists. */
    campaignId: Id.nullable(),
    ...crmOffsetPage,
  }),
]);
export type RecruitingCrmDataInput = z.infer<typeof RecruitingCrmDataInputSchema>;
/** Business meaning of a saved sequence's state; source codes never reach the UI. */
export const RecruitingSequenceStatusSchema = z.enum([
  "draft",
  "active",
  "paused",
  "completed",
  "stopped",
]);
export type RecruitingSequenceStatus = z.infer<typeof RecruitingSequenceStatusSchema>;
/** One person's state inside a saved sequence. */
export const RecruitingSequenceLeadStatusSchema = z.enum([
  "active",
  "paused",
  "completed",
  "bounced",
  "unsubscribed",
  "skipped",
]);
export type RecruitingSequenceLeadStatus = z.infer<typeof RecruitingSequenceLeadStatusSchema>;
export const RecruitingCrmDataOutputSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("presence"),
    source: CrmBrowseSource.extend({ organizationId: z.uuid() }),
    checkedAt: IsoDate,
    candidateIds: z.array(z.uuid()),
    roleCandidateIds: z.array(z.uuid()).optional(),
  }),
  z.strictObject({
    operation: z.literal("memberships"),
    checkedAt: IsoDate,
    sources: z.array(
      CrmBrowseSource.extend({
        status: z.enum(["ready", "unavailable"]),
        memberships: z.array(
          z.strictObject({
            organizationId: z.uuid(),
            name: z.string().nullable(),
            role: z.string(),
          }),
        ),
      }),
    ),
  }),
  z.strictObject({
    operation: z.literal("roles"),
    source: CrmBrowseSource.extend({ organizationId: z.uuid() }),
    checkedAt: IsoDate,
    items: z.array(CrmBrowseRole),
  }),
  z.strictObject({
    operation: z.literal("candidates"),
    source: CrmBrowseSource.extend({ organizationId: z.uuid() }),
    checkedAt: IsoDate,
    scope: z.enum(["organization", "legacy_role_labels", "stored_role"]),
    selectedRole: CrmBrowseRole.nullable(),
    items: z.array(CrmBrowseCandidate),
    /** Null on pages by id, which do not count the organization. */
    total: z.number().int().nonnegative().nullable(),
    offset: z.number().int().nonnegative(),
    nextOffset: z.number().int().nonnegative().nullable(),
    /** Pages by id: the `after` for the next page, null at the end. */
    nextAfter: z.uuid().nullable().optional(),
    ...crmNextCursor,
  }),
  z.strictObject({
    operation: z.literal("important"),
    source: CrmBrowseSource.extend({ organizationId: z.uuid() }),
    checkedAt: IsoDate,
    scope: z.literal("organization_candidate_roles"),
    items: z.array(CrmBrowseCandidate.extend(CrmBrowseTracking.shape)),
    total: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    nextOffset: z.number().int().nonnegative().nullable(),
    ...crmNextCursor,
  }),
  z.strictObject({
    operation: z.literal("candidateDetails"),
    source: CrmBrowseSource.extend({ organizationId: z.uuid() }),
    checkedAt: IsoDate,
    scope: z.literal("stored_candidate_details"),
    outbox: CrmBrowseOutbox,
    candidateId: z.uuid(),
    review: z
      .strictObject({
        id: z.uuid(),
        crmRoleId: z.uuid().nullable(),
        stage: z.string().nullable(),
        reviewed: z.boolean().nullable(),
        result: z.enum(["approved", "rejected", "pooled"]).nullable(),
        notes: z.string().nullable(),
        updatedAt: IsoDate,
        candidateName: z.string().nullable(),
        roleTitle: z.string().nullable(),
      })
      .nullable(),
    roleTracking: z.array(CrmBrowseTracking),
    roleInterests: z.array(
      z.strictObject({
        roleKey: z.string().min(1),
        clientLabel: z.string(),
        roleLabel: z.string(),
        interest: z.enum(["interested", "declined", "unknown"]),
        source: z.enum(["manual", "ai", "instantly"]).nullable(),
      }),
    ),
    campaignAssociations: z.strictObject({
      leadCampaigns: z.array(
        z.strictObject({
          leadId: Id,
          campaignId: Id.nullable(),
          campaign: CrmBrowseCampaign.nullable(),
        }),
      ),
      pipelineCampaign: CrmBrowseCampaign.nullable(),
      offset: z.number().int().nonnegative(),
      nextOffset: z.number().int().nonnegative().nullable(),
    }),
  }),
  z.strictObject({
    operation: z.literal("roleCampaigns"),
    source: CrmBrowseSource.extend({ organizationId: z.uuid() }),
    checkedAt: IsoDate,
    scope: z.literal("stored_role_campaigns"),
    crmRoleId: z.uuid(),
    items: z.array(CrmBrowseCampaign.omit({ crmRoleId: true, clientId: true })),
    offset: z.number().int().nonnegative(),
    nextOffset: z.number().int().nonnegative().nullable(),
    ...crmNextCursor,
  }),
  z.strictObject({
    operation: z.literal("mail"),
    source: CrmBrowseSource.extend({ organizationId: z.uuid() }),
    checkedAt: IsoDate,
    scope: z.literal("stored_candidate_correspondence"),
    outboxScope: z.literal("unavailable_for_role").optional(),
    outbox: CrmBrowseOutbox,
    candidateId: z.uuid(),
    nativeCorrespondence: z.array(RecruitingNativeCorrespondenceSchema),
    items: z.array(CrmMailItem),
    nextCursor: CrmMailCursor.nullable(),
  }),
  z.strictObject({
    operation: z.literal("roleMail"),
    source: CrmBrowseSource.extend({ organizationId: z.uuid() }),
    checkedAt: IsoDate,
    scope: z.literal("stored_role_correspondence"),
    crmRoleId: z.uuid(),
    /** False when the connected CRM has no role-wide mail read; callers read per candidate instead. */
    supported: z.boolean(),
    items: z.array(CrmMailItem.extend({ candidateId: z.uuid() })),
    offset: z.number().int().nonnegative(),
    nextOffset: z.number().int().nonnegative().nullable(),
    ...crmNextCursor,
  }),
  z.strictObject({
    operation: z.literal("campaigns"),
    source: CrmBrowseSource.extend({ organizationId: z.uuid() }),
    checkedAt: IsoDate,
    items: z.array(
      z.strictObject({
        id: Id,
        name: z.string(),
        status: z.number().int().nullable(),
        crmRoleId: z.uuid().nullable(),
        clientId: z.uuid().nullable(),
        createdAt: IsoDate.nullable(),
        updatedAt: IsoDate.nullable(),
        syncedAt: IsoDate,
      }),
    ),
    offset: z.number().int().nonnegative(),
    nextOffset: z.number().int().nonnegative().nullable(),
    ...crmNextCursor,
  }),
  z.strictObject({
    operation: z.literal("sequenceStats"),
    source: CrmBrowseSource.extend({ organizationId: z.uuid() }),
    checkedAt: IsoDate,
    /** Only people with a saved sequence record; absent people have none. */
    items: z.array(
      z.strictObject({
        candidateId: z.uuid(),
        sequences: z.number().int().nonnegative(),
        opens: z.number().int().nonnegative().nullable(),
        replies: z.number().int().nonnegative().nullable(),
        lastContactAt: IsoDate.nullable(),
        lastReplyAt: IsoDate.nullable(),
        status: RecruitingSequenceLeadStatusSchema.nullable(),
        syncedAt: IsoDate,
      }),
    ),
  }),
  z.strictObject({
    operation: z.literal("unassignedSequences"),
    source: CrmBrowseSource.extend({ organizationId: z.uuid() }),
    checkedAt: IsoDate,
    items: z.array(
      z.strictObject({
        id: Id,
        name: z.string(),
        status: RecruitingSequenceStatusSchema.nullable(),
        people: z.number().int().nonnegative(),
        opened: z.number().int().nonnegative(),
        replied: z.number().int().nonnegative(),
        lastContactAt: IsoDate.nullable(),
        syncedAt: IsoDate,
      }),
    ),
  }),
  z.strictObject({
    operation: z.literal("campaignLeads"),
    source: CrmBrowseSource.extend({ organizationId: z.uuid() }),
    checkedAt: IsoDate,
    campaignId: Id.nullable(),
    items: z.array(
      z.strictObject({
        id: Id,
        person: z
          .strictObject({
            name: z.string(),
            email: z.string().nullable(),
            profileImageUrl: z.string().nullable(),
          })
          .nullable()
          .optional(),
        candidateId: z.uuid().nullable(),
        status: z.number().int().nullable(),
        interestStatus: z.number().int().nullable(),
        openCount: z.number().int().nullable(),
        replyCount: z.number().int().nullable(),
        lastContactAt: IsoDate.nullable(),
        lastReplyAt: IsoDate.nullable(),
        syncedAt: IsoDate,
      }),
    ),
    offset: z.number().int().nonnegative(),
    nextOffset: z.number().int().nonnegative().nullable(),
    ...crmNextCursor,
  }),
]);
export type RecruitingCrmDataOutput = z.infer<typeof RecruitingCrmDataOutputSchema>;

/** Existing first-party CRM MCP payloads, validated before projecting the live read view. */
export const RecruitingCrmMembershipRowsSchema = z.array(
  z.object({
    organization_id: z.uuid(),
    role: z.string(),
    organizations: z.object({ name: z.string() }).nullable(),
  }),
);
export const RecruitingCrmMessagesReadSchema = z.array(
  z.object({
    id: z.uuid(),
    organization_id: z.uuid(),
    candidate_id: z.uuid(),
    author_user_id: z.uuid(),
    body: z.string(),
    status: z.enum(["pending", "processing", "sent", "failed"]),
    polished_body: z.string().nullable(),
    instantly_email_id: z.string().nullable(),
    error: z.string().nullable(),
    created_at: IsoDate,
    sent_at: IsoDate.nullable(),
  }),
);
const CrmNativeRole = z.object({
  role_spec_id: z.uuid(),
  role_label: z.string(),
  summary: z.string().nullable(),
});
export const RecruitingCrmClientsReadSchema = z.array(
  z.object({ client_id: z.uuid(), client_label: z.string(), roles: z.array(CrmNativeRole) }),
);
export const RecruitingCrmRoleReadSchema = CrmNativeRole.extend({
  client_id: z.uuid(),
  client_label: z.string(),
  description: z.string().nullable(),
  jd_text: z.string().nullable(),
  jd_url: z.string().nullable(),
});
export const RecruitingCrmCandidatesReadSchema = z.object({
  total: z.number().int().nonnegative().nullable(),
  next_after: z.uuid().nullable().optional(),
  rows: z.array(
    z.object({
      candidate_id: z.uuid(),
      full_name: z.string(),
      email: z.string().nullable(),
      phone: z.string().nullable(),
      linkedin_url: z.string().nullable(),
      location: z.string().nullable().optional(),
      headline: z.string().nullable().optional(),
      stage: z.string().nullable(),
      contact_status: z.string(),
      outreach_status: z.string(),
      role_spec_id: z.uuid().nullable(),
      client_label: z.string(),
      role_label: z.string(),
      interest: z.string().nullable().optional(),
      reviewed: z.boolean().nullable().optional(),
      last_reply_at: IsoDate.nullable().optional().catch(null),
      resume_received: z.boolean().nullable().optional(),
      company: z.string().nullable().optional(),
      profile: RecruitingCrmProfileSchema.optional(),
    }),
  ),
});
const CrmStoredEmail = z.object({
  id: z.string().min(1),
  organization_id: z.uuid(),
  candidate_id: z.uuid().nullable(),
  lead_email: z.string().nullable(),
  thread_id: z.string().nullable(),
  direction: z.enum(["sent", "received", "manual"]).nullable(),
  timestamp_email: IsoDate.nullable(),
  campaign_id: z.string().nullable(),
  from_address: z.string().nullable(),
  to_address: z.string().nullable(),
  subject: z.string().nullable(),
  body_text: z.string().nullable(),
});
const CrmStoredTime = IsoDate.nullable();
export const RecruitingCrmCampaignsReadSchema = z.object({
  organization_id: z.uuid(),
  campaigns: z.array(
    z.object({
      id: Id,
      name: z.string(),
      status: z.number().int().nullable(),
      role_spec_id: z.uuid().nullable(),
      client_id: z.uuid().nullable(),
      timestamp_created: CrmStoredTime,
      timestamp_updated: CrmStoredTime,
      synced_at: IsoDate,
    }),
  ),
  pagination: z.literal("offset"),
  offset: z.number().int().nonnegative(),
  next_offset: z.number().int().nonnegative().nullable(),
});
export const RecruitingCrmCampaignLeadsReadSchema = z.object({
  organization_id: z.uuid(),
  campaign_id: Id.nullable(),
  leads: z.array(
    z.object({
      id: Id,
      candidate_id: z.uuid().nullable(),
      status: z.number().int().nullable(),
      interest_status: z.number().int().nullable(),
      email_open_count: z.number().int().nullable(),
      email_reply_count: z.number().int().nullable(),
      timestamp_last_contact: CrmStoredTime,
      timestamp_last_reply: CrmStoredTime,
      synced_at: IsoDate,
    }),
  ),
  pagination: z.literal("offset"),
  offset: z.number().int().nonnegative(),
  next_offset: z.number().int().nonnegative().nullable(),
});
const CrmStoredLead = RecruitingCrmCampaignLeadsReadSchema.shape.leads.element;
/** Every stored lead of the listed people, across campaigns. */
export const RecruitingCrmPersonLeadsReadSchema = z.object({
  organization_id: z.uuid(),
  leads: z.array(CrmStoredLead.extend({ campaign_id: Id.nullable(), candidate_id: z.uuid() })),
});
/** Campaigns with no role, each with its people, opened, replied and last contact. */
export const RecruitingCrmUnassignedReadSchema = z.object({
  organization_id: z.uuid(),
  campaigns: z.array(
    RecruitingCrmCampaignsReadSchema.shape.campaigns.element.extend({
      role_spec_id: z.null(),
      people: z.number().int().nonnegative(),
      opened: z.number().int().nonnegative(),
      replied: z.number().int().nonnegative(),
      last_contact_at: CrmStoredTime,
    }),
  ),
});
export const RecruitingCrmRoleMailReadSchema = z.object({
  version: z.literal(2),
  candidate_id: z.uuid().nullable().optional(),
  organization_id: z.uuid(),
  role_id: z.uuid(),
  pagination: z.literal("offset"),
  messages: z.array(
    CrmStoredEmail.extend({ candidate_id: z.uuid(), eaccount: z.string().nullable().optional() }),
  ),
  next_offset: z.number().int().nonnegative().nullable(),
});
export const RecruitingCrmMailReadSchema = z.object({
  organization_id: z.uuid(),
  candidate_id: z.uuid(),
  pagination: z.literal("offset"),
  messages: z.array(CrmStoredEmail),
  next_cursor: CrmBrowseCursor.nullable(),
});

const CrmNativeTracking = z.object({
  role_key: z.string().min(1),
  client_label: z.string(),
  role_label: z.string(),
  high_signal: z.boolean(),
  workflow_status: CrmBrowseWorkflow.nullable(),
  high_signal_at: IsoDate.nullable(),
  status_changed_at: IsoDate.nullable(),
  updated_at: IsoDate,
});
const CrmNativeCampaign = z.object({
  id: Id,
  name: z.string(),
  status: z.number().int().nullable(),
  role_spec_id: z.uuid().nullable(),
  client_id: z.uuid().nullable(),
  synced_at: IsoDate,
});
export const RecruitingCrmImportantReadSchema = z.object({
  total: z.number().int().nonnegative(),
  rows: z.array(
    RecruitingCrmCandidatesReadSchema.shape.rows.element.extend({
      role_tracking: z.tuple([CrmNativeTracking.omit({ client_label: true, role_label: true })]),
    }),
  ),
});
export const RecruitingCrmDetailsReadSchema = z.object({
  organization_id: z.uuid(),
  candidate_id: z.uuid(),
  review: z
    .object({
      id: z.uuid(),
      organization_id: z.uuid(),
      candidate_id: z.uuid(),
      role_spec_id: z.uuid().nullable(),
      stage: z.string().nullable(),
      reviewed: z.boolean().nullable(),
      review_result: z.enum(["approved", "rejected", "pooled"]).nullable(),
      notes: z.string().nullable(),
      updated_at: IsoDate,
      candidate_full_name: z.string().nullable(),
      canonical_role_title: z.string().nullable(),
      reviewId: z.uuid().optional(),
    })
    .nullable(),
  role_tracking: z.array(CrmNativeTracking.extend({ candidate_id: z.uuid() })),
  role_interests: z.array(
    z.object({
      role_key: z.string().min(1),
      client_label: z.string(),
      role_label: z.string(),
      interest: z.enum(["interested", "declined", "unknown"]),
      source: z.enum(["manual", "ai", "instantly"]).nullable(),
    }),
  ),
  campaign_associations: z.object({
    lead_campaigns: z.array(
      z.object({ lead_id: Id, campaign_id: Id.nullable(), campaign: CrmNativeCampaign.nullable() }),
    ),
    pipeline_campaign: CrmNativeCampaign.nullable(),
    pagination: z.literal("offset"),
    offset: z.number().int().nonnegative(),
    next_offset: z.number().int().nonnegative().nullable(),
  }),
});
export const RecruitingCrmRoleCampaignsReadSchema = z.object({
  organization_id: z.uuid(),
  role_spec_id: z.uuid(),
  campaigns: z.array(CrmNativeCampaign.omit({ role_spec_id: true, client_id: true })),
  pagination: z.literal("offset"),
  offset: z.number().int().nonnegative(),
  next_offset: z.number().int().nonnegative().nullable(),
});

// Owner-scoped follow-up reminders (role and/or candidate), shared by RPC and the agent tool.
export const RecruitingReminderStatusSchema = z.enum(["open", "done", "dismissed"]);
// Keys written before the rename, in old conversations and saved links, keep working. A key given
// as lists and Results show it (linkedin:/in/x) names a saved person: the agent was refused for
// leaving the prefix out and then saved the reminder attached to nobody (branch play, 11-26).
// Validate the wire key before normalization so SDK discovery and the executor agree.
export const ReminderCandidateKey = z.string().trim().min(1).max(300)
  .regex(/^[a-z]+:\S+$/, 'Use a candidate key from the list, "sourced:<key>" or "crm:<id>"')
  .transform((value) =>
    /^(sourced|crm):/.test(value)
      ? value
      : `sourced:${value.replace(/^autumn:/, "")}`,
  )
  .pipe(Text.max(300));
/** Actual profile opens, retained in the existing native event history. */
export const RecruitingProfileActivityInput = z.strictObject({
  roleId: RecruitingId,
  candidateKey: ReminderCandidateKey,
});
export const RecordRecruitingProfileViewInput = RecruitingProfileActivityInput.extend({
  viewId: z.uuid(),
});
export const RecruitingProfileViewSchema = z.strictObject({
  roleTitle: z.string(),
  id: Id,
  at: IsoDate,
  actorName: z.string().nullable(),
});
export const RecruitingProfileActivityOutput = z.strictObject({
  items: z.array(RecruitingProfileViewSchema),
  hasMore: z.boolean(),
});
export type RecruitingProfileView = z.infer<typeof RecruitingProfileViewSchema>;
export type RecruitingProfileActivityInput = z.infer<typeof RecruitingProfileActivityInput>;
export type RecordRecruitingProfileViewInput = z.infer<typeof RecordRecruitingProfileViewInput>;
const ReminderTitle = Text.max(200);
export const RecruitingReminderPartySchema = z.enum(["client", "candidate"]);
const ReminderNote = z.string().max(4000);
export const RecruitingReminderSchema = z.strictObject({
  id: RecruitingId,
  roleId: RecruitingId.nullable(),
  candidateKey: z.string().nullable(),
  title: z.string(),
  note: z.string().nullable(),
  dueAt: IsoDate,
  status: RecruitingReminderStatusSchema,
  completedAt: IsoDate.nullable(),
  createdBy: z.enum(["user", "agent"]),
  createdAt: IsoDate,
  /**
   * "Remind me if no reply": the role's email thread it waits on, the person's address and our
   * latest sent message there. A reply ends the wait (outcome replied), a bounce makes it due now
   * (bounced), an opt-out ends it (opted_out); a newer sent message restarts a weekday wait.
   */
  noReply: z
    .strictObject({
      threadKey: z.string(),
      contactEmail: z.string().nullable(),
      sentAt: IsoDate,
      waitBusinessDays: z.number().int().nullable(),
      timeZone: z.string().nullable(),
    })
    .nullable(),
  outcome: z.enum(["replied", "bounced", "opted_out"]).nullable(),
  /** A promise made after recommending someone: to chase the client, or to update the candidate. */
  party: RecruitingReminderPartySchema.nullable().optional(),
});
export type RecruitingReminder = z.infer<typeof RecruitingReminderSchema>;
/** Waits on a role's email thread (the inbox thread key) instead of firing unconditionally. */
const ReminderNoReplyInput = z.strictObject({
  threadKey: Text.max(8192),
  /** Weekdays after our latest sent message (09:00 in timeZone); omit to keep dueAt. */
  waitBusinessDays: z.number().int().min(1).max(30).optional(),
  /** IANA time zone, e.g. "America/Chicago"; required with waitBusinessDays. */
  timeZone: Text.max(64).optional(),
});
export const ListRecruitingRemindersInput = z.strictObject({
  candidateKey: ReminderCandidateKey.optional(),
  /** Match any of these keys (OR with `candidateKey`), e.g. a person's search-result and CRM keys. */
  candidateKeys: z.array(ReminderCandidateKey).max(10).optional(),
  roleId: RecruitingId.optional(),
  /** Only the "remind me if no reply" waits on this inbox thread. */
  threadKey: z.string().min(1).max(8192).optional(),
  status: RecruitingReminderStatusSchema.optional(),
  dueBefore: IsoDate.optional(),
});
export type ListRecruitingRemindersInput = z.infer<typeof ListRecruitingRemindersInput>;
export const ListRecruitingRemindersOutput = z.strictObject({
  items: z.array(RecruitingReminderSchema),
  overdueCount: z.number().int().min(0),
});
export const CreateRecruitingReminderInput = z.strictObject({
  roleId: RecruitingId.optional(),
  candidateKey: ReminderCandidateKey.optional(),
  title: ReminderTitle,
  note: ReminderNote.optional(),
  /** Required unless noReply.waitBusinessDays sets it. */
  dueAt: IsoDate.optional(),
  /** Remind only if the person has not replied in this thread by then (roleId required). */
  noReply: ReminderNoReplyInput.optional(),
  party: RecruitingReminderPartySchema.optional(),
});
export type CreateRecruitingReminderInput = z.infer<typeof CreateRecruitingReminderInput>;
export const UpdateRecruitingReminderInput = z.strictObject({
  id: RecruitingId,
  title: ReminderTitle.optional(),
  note: ReminderNote.nullable().optional(),
  dueAt: IsoDate.optional(),
  status: RecruitingReminderStatusSchema.optional(),
});
export type UpdateRecruitingReminderInput = z.infer<typeof UpdateRecruitingReminderInput>;
export const DeleteRecruitingReminderInput = z.strictObject({ id: RecruitingId });


/** Copies the user's CRM roles, contacts, role links and role mail into the product's own rows. */
export const RecruitingCrmSyncInputFields = {
  /** Reads everything and reports what would change; writes nothing. */
  dryRun: z.boolean().optional(),
  /** Pass back `nextCursor` until it is null; each call does a bounded slice of the reads. */
  cursor: z.string().max(65_536).optional(),
};
const RecruitingCrmSyncCounts = z.strictObject({
  seen: z.number().int().nonnegative(),
  created: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  archived: z.number().int().nonnegative(),
  restored: z.number().int().nonnegative(),
});
export type RecruitingCrmSyncCounts = z.infer<typeof RecruitingCrmSyncCounts>;
export const RecruitingCrmSyncOutputSchema = z.strictObject({
  dryRun: z.boolean(),
  startedAt: IsoDate,
  nextCursor: z.string().nullable(),
  organizations: z.number().int().nonnegative(),
  roles: RecruitingCrmSyncCounts,
  contacts: RecruitingCrmSyncCounts,
  links: RecruitingCrmSyncCounts,
  messages: RecruitingCrmSyncCounts,
  /** Stored outreach campaigns and their lead stats. Never archived by the sync. */
  campaigns: RecruitingCrmSyncCounts,
  leads: RecruitingCrmSyncCounts,
  /** Reads that could not complete; their rows are left as they were (nothing archived). */
  skipped: z.array(
    z.strictObject({
      organizationId: z.uuid().nullable(),
      crmRoleId: z.uuid().nullable(),
      step: z.enum(["organizations", "roles", "contacts", "links", "mail", "campaigns", "leads"]),
      reason: z.string(),
    }),
  ),
});
export type RecruitingCrmSyncOutput = z.infer<typeof RecruitingCrmSyncOutputSchema>;

/** Server-side progress of a CRM sync, carried between calls; every read it names is re-authorized. */
const CrmSyncCursorCounts = z.object({
  seen: z.number().int().nonnegative(),
  created: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  unchanged: z.number().int().nonnegative(),
  archived: z.number().int().nonnegative(),
  restored: z.number().int().nonnegative(),
});
const emptyCrmSyncCursorCounts = () => ({
  seen: 0,
  created: 0,
  updated: 0,
  unchanged: 0,
  archived: 0,
  restored: 0,
});
export const RecruitingCrmSyncCursorSchema = z.object({
  v: z.literal(1),
  dryRun: z.boolean(),
  startedAt: z.iso.datetime(),
  orgs: z.array(
    z.object({
      s: z.string(),
      r: z.number().int().positive(),
      o: z.uuid(),
      organizationName: z.string().nullable().optional(),
      roles: z.array(z.uuid()).optional(),
      /** Filled when this organization's campaign list completes; drives the leads step. */
      campaigns: z.array(Id).optional(),
    }),
  ),
  at: z.object({
    g: z.number().int().nonnegative(),
    step: z.enum(["roles", "contacts", "links", "mail", "campaigns", "leads"]),
    j: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    /** Contacts step: the last CRM candidate id copied (pages in id order). */
    after: z.uuid().optional(),
    /** Stored active rows this pass has matched so far, for the dry-run archive count. */
    matched: z.number().int().nonnegative(),
    seen: z.array(z.uuid()),
  }),
  totals: z.object({
    roles: CrmSyncCursorCounts,
    contacts: CrmSyncCursorCounts,
    links: CrmSyncCursorCounts,
    messages: CrmSyncCursorCounts,
    // Progress saved before campaigns were synced has no campaign totals yet.
    campaigns: CrmSyncCursorCounts.default(emptyCrmSyncCursorCounts),
    leads: CrmSyncCursorCounts.default(emptyCrmSyncCursorCounts),
  }),
  skipped: RecruitingCrmSyncOutputSchema.shape.skipped,
});
export type RecruitingCrmSyncCursor = z.infer<typeof RecruitingCrmSyncCursorSchema>;

export const RecruitingCrmPresenceReadSchema = z.object({
  version: z.literal(2),
  candidate_ids: z.array(z.uuid()).max(50),
  role_candidate_ids: z.array(z.uuid()).max(50).nullable(),
});
// Owner-scoped candidate notes, shared by RPC and the agent tool. Same candidate keys as reminders.
const NoteBody = Text.max(8000);
export const RecruitingCandidateNoteSchema = z.strictObject({
  id: RecruitingId,
  roleId: RecruitingId.nullable(),
  candidateKey: z.string(),
  body: z.string(),
  attachments: z.array(
    z.strictObject({
      id: Id,
      name: z.string(),
      mimeType: z.string(),
      size: z.number().int().nonnegative(),
    }),
  ),
  createdBy: z.enum(["user", "agent"]),
  authorName: z.string().optional(),
  createdAt: IsoDate,
  updatedAt: IsoDate,
});
export type RecruitingCandidateNote = z.infer<typeof RecruitingCandidateNoteSchema>;
export const ListRecruitingCandidateNotesInput = z.strictObject({
  candidateKeys: z.array(ReminderCandidateKey).min(1).max(10),
  roleId: RecruitingId.optional(),
});
export type ListRecruitingCandidateNotesInput = z.infer<typeof ListRecruitingCandidateNotesInput>;
export const ListRecruitingCandidateNotesOutput = z.strictObject({
  items: z.array(RecruitingCandidateNoteSchema),
});
export const CreateRecruitingCandidateNoteInput = z.strictObject({
  candidateKey: ReminderCandidateKey,
  roleId: RecruitingId.optional(),
  body: NoteBody,
  artifactIds: z.array(Id).max(ATTACHMENT_MAX_COUNT).optional(),
});
export type CreateRecruitingCandidateNoteInput = z.infer<typeof CreateRecruitingCandidateNoteInput>;
export const UpdateRecruitingCandidateNoteInput = z.strictObject({
  id: RecruitingId,
  body: NoteBody,
  artifactIds: z.array(Id).max(ATTACHMENT_MAX_COUNT).optional(),
});
export type UpdateRecruitingCandidateNoteInput = z.infer<typeof UpdateRecruitingCandidateNoteInput>;
export const DeleteRecruitingCandidateNoteInput = z.strictObject({ id: RecruitingId });
export const RecruitingNotesToolInputSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("list_contact_addresses"), candidateKey: Id }),
  z.strictObject({
    operation: z.literal("confirm_contact_address"),
    candidateKey: Id,
    address: z.email(),
    sourceId: Id,
    sentMessageId: Id,
    authorizationQuote: Text.max(5000),
  }),
  ArchiveMailMaterialInput,
  ReadMailDispositionInput,
  ResolveMailMaterialsInput,
  ReadMailFilesInput,
  ListMailMaterialsTool,
  ListRecruitingCandidateNotesInput.extend({ operation: z.literal("list") }),
  CreateRecruitingCandidateNoteInput.extend({ operation: z.literal("create") }),
  UpdateRecruitingCandidateNoteInput.extend({ operation: z.literal("update") }),
  DeleteRecruitingCandidateNoteInput.extend({ operation: z.literal("delete") }),
  // The Contacts page's tags, by the personKey recruiting_candidates contacts returns; the
  // handler parses the fields with the page's own UpdateRecruitingContactTagsInput.
  z.strictObject({
    operation: z.literal("tag_contacts"),
    personKeys: z.array(z.string().min(1).max(600)).min(1).max(500),
    add: z.array(Text.max(60)).max(10).optional(),
    remove: z.array(Text.max(60)).max(10).optional(),
  }),
]);
export type RecruitingNotesToolInput = z.infer<typeof RecruitingNotesToolInputSchema>;
export const RecruitingCalibrationRoundSchema = z.strictObject({
  requestTable: z.literal(true).optional(),
  shortlistedCount: z.number().int().nonnegative().optional(),
  round: z.number().int().positive(),
  createdAt: IsoDate,
  approvedAt: IsoDate.nullable(),
  progress: RecruitingRequestProgressSchema.optional(),
  expansionAuthorized: z.boolean().optional(),
  rejected: z.boolean().optional(),
  candidates: z.array(
    z.strictObject({
      /** The number this person carries in the round's list, so "number 6" is read, not counted. */
      number: z.number().int().positive(),
      candidateKey: RecruitingId,
      name: z.string().nullable(),
      title: z.string().nullable(),
      company: z.string().nullable(),
      location: z.string().nullable(),
      linkedinUrl: z.string().nullable(),
      qualification: RecruitingCandidateQualificationSchema.optional(),
      /** The recruiter's saved decision on this person, when one stands. */
      decision: z.enum(["hold", "pass"]).optional(),
      /** What the recruiter said of this person, when it is saved. */
      recruiterVerdict: z.enum(["good_example", "not_fit"]).optional(),
    }),
  ),
});
export type RecruitingCalibrationRound = z.infer<typeof RecruitingCalibrationRoundSchema>;
export const RecruitingCalibrationRoundOutput = z.strictObject({
  progress: RecruitingRequestProgressSchema.optional(),
  roleId: RecruitingId.nullable(),
  round: RecruitingCalibrationRoundSchema.nullable(),
  /** Verified people of the role the chat has not shown yet (request_state's list), by key. */
  notShownInChat: z.array(z.string()).optional(),
  /** The run that recorded the round; its card is the one that takes the round's votes. */
  runId: Id.nullable().optional(),
});
export type RecruitingCalibrationRoundOutput = z.infer<typeof RecruitingCalibrationRoundOutput>;
