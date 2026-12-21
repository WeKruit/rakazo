import { z } from "zod";

const criteria = z.array(
  z.object({
    id: z.string(),
    statement: z.string(),
    verificationMethod: z.enum(["profile", "spoken_language"]).optional(),
    confirmationRequired: z.literal(true).optional(),
  }),
);
export const ExaRunBinding = z.object({
  roleId: z.string(),
  requestId: z.string().nullable(),
  maxPeople: z.number().int().positive().optional(),
  requirementsRevision: z.number().int(),
  creationKey: z.string(),
  createdAt: z.iso.datetime(),
  runId: z.string(),
  hardCriteria: criteria,
  candidateKeys: z.array(z.string()),
  sourceExclusionEffectId: z.string().optional(),
  roundDirections: z.array(z.object({ messageId: z.string(), quote: z.string(), summary: z.string() })).optional(),
});
export type ExaRunBinding = z.infer<typeof ExaRunBinding>;

export const ExaCompletedPeopleRun = z.object({
  id: z.string(),
  status: z.literal("completed"),
  output: z.object({
    structured: z.object({ people: z.array(z.unknown()) }),
    grounding: z.array(z.unknown()).optional(),
  }),
});
export const ExaGroundedPerson = z.object({
  linkedin_url: z.string(),
  name: z.string().trim().min(1),
  hard_criteria: z.unknown(),
});
export const ExaRequirementFinding = z.object({
  id: z.string(),
  verification_method: z.enum(["profile", "spoken_language"]).optional(),
  status: z.enum(["confirmed", "insufficient", "contradicted"]),
  evidence: z.string().nullable(),
  source_urls: z.array(z.string()).optional(),
});
export const ExaGrounding = z.object({
  field: z.string(),
  citations: z.array(z.object({ url: z.string() })),
});

export type ExaFindingStatus = "confirmed" | "insufficient" | "contradicted";
export const RecruitingLanguageEvidence = z.object({
  verdict: z.enum(["confirmed", "strong", "possible", "unknown", "no sign"]),
  evidence: z.string().optional(),
});
export type RecruitingLanguageEvidence = z.infer<typeof RecruitingLanguageEvidence>;
export type ExaVerificationIssue =
  | "read_failed"
  | "unmatched_requirement"
  | "missing_evidence"
  | "unattributed_source";

export type ExaAssessmentEvidence = {
  runId: string;
  creationKey: string;
  createdAt: string;
  requestId: string | null;
  sourceEffectId: string;
  sourceUrls: string[];
  hardCriteria: {
    id: string;
    statement: string;
    status: ExaFindingStatus;
    providerStatus?: ExaFindingStatus;
    verificationMethod?: "profile" | "spoken_language";
    confirmationRequired?: true;
    languageCheck?: RecruitingLanguageEvidence;
    verificationIssue?: ExaVerificationIssue;
    /** The judge's level on the full profile, for people a quick search found (P3). */
    judgeLevel?: "strong" | "partial" | "silent" | "opposite";
    evidence: string;
    sourceUrls: string[];
    sources?: { url: string; scope: "person" | "finding" }[];
  }[];
  /** The judge's findings on the role's nice-to-haves; they never enter the grade (P2). */
  preferredCriteria?: ExaAssessmentEvidence["hardCriteria"];
};
