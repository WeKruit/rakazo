import * as z from "zod";
import { Id, IsoDate } from "./ids.js";

const category = z
  .enum(["resume", "portfolio", "profile", "contact", "sharing_permission", "other"])
  .describe("contact: any number, address or account the candidate gives to reach them, even for a single use.");
const sharing = z.strictObject({
  decision: z.enum(["allow", "withdraw"]),
  target: z.union([
    z.strictObject({ category: category.exclude(["sharing_permission"]) }),
    z.strictObject({ materialReceiptId: Id }),
  ]),
  recipients: z.array(z.email()).min(1).optional().describe("Exact addresses only when the candidate limited the decision to those recipients. Omit for all third parties."),
});
const link = z.strictObject({ kind: z.literal("url"), url: z.httpUrl().max(8192) });
const filedText = z.strictObject({ kind: z.literal("text"), text: z.string().min(1) });
const excerpt = filedText.extend({ text: z.string().min(1).max(2000) });
const boundary = z.string().min(1).max(2000);
const textRange = z.strictObject({
  kind: z.literal("text_range"),
  startText: boundary.describe("Exact unique opening words of the material in the original email."),
  endText: boundary.describe("Exact unique closing words, inclusive of the final item."),
});
const attachment = z.strictObject({ kind: z.literal("attachment"), artifactId: Id });
const original = z.strictObject({ sourceId: Id, providerMessageId: Id });
export const ReadMailDispositionInput = original.extend({
  operation: z.literal("read_mail_disposition"),
});
export const MailDispositionSchema = original.extend({
  outcome: z.enum(["archived", "no_new_material", "needs_clarification"]),
  materialReceiptIds: z.array(Id),
  reason: z.string().trim().min(1).max(2000).optional(),
  recruiterUpdate: z
    .string()
    .trim()
    .min(1)
    .max(700)
    .optional()
    .describe(
      "For an incoming email, a short update in the recruiter's language about this sender's new information and each action taken for them, as its receipt shows. Add a decision only if still needed. Omit other people’s progress and routine filing details.",
    ),
  clarificationMessageId: Id.optional().describe(
    "Role conversation message displaying the existing clarification question or candidate reply approval.",
  ),
  suppliedCategories: z.array(category).optional(),
});
export const ResolveMailMaterialsInput = MailDispositionSchema.extend({
  operation: z.literal("resolve_mail_materials"),
  materialReceiptIds: z.array(Id).default([]),
  suppliedCategories: z
    .array(category)
    .describe(
      "Categories the author newly supplies here that are not yet on this person's role profile; a calendar or draft is not the profile. [] if none.",
    ),
})
  .refine(
    (x) => !x.clarificationMessageId || x.outcome === "needs_clarification",
    "Only a clarification can cite a question card",
  )
  .refine(
    (x) => new Set(x.materialReceiptIds).size === x.materialReceiptIds.length,
    "Duplicate material receipt",
  )
  .refine(
    (x) => x.outcome !== "archived" || x.materialReceiptIds.length > 0,
    "Archived mail requires material receipts",
  )
  .refine(
    (x) => x.outcome !== "no_new_material" || !x.materialReceiptIds.length,
    "No new material cannot include filed receipts",
  )
  .refine(
    (x) => x.outcome !== "no_new_material" || !x.suppliedCategories.length,
    "File each supplied item with archive_material and resolve the original as archived",
  )
  .refine(
    (x) => x.outcome === "archived" || x.reason,
    "Explain the outstanding question or why there is no new material",
  );
export type MailDisposition = z.infer<typeof MailDispositionSchema>;
export type ResolveMailMaterials = z.infer<typeof ResolveMailMaterialsInput>;
export const ReadMailFilesInput = original.extend({ operation: z.literal("read_mail_files") });
const resumeOwner = z.strictObject({
  identity: z.enum(["matched", "unconfirmed"]),
  ownerIdentityQuote: z.string().trim().min(1).max(1000).optional().describe("Exact résumé heading identifying the subject."),
});
const evidenceQuote = z.string().trim().min(1);
const sectionQuotes = z.array(evidenceQuote).min(1);
const resumeSection = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.enum(["education", "experience", "skills", "projects", "certifications", "languages"]),
    quotes: sectionQuotes,
  }),
  z.strictObject({kind: z.literal("other"), heading: evidenceQuote, quotes: sectionQuotes}),
]);
export const ResumeProfileSchema = resumeOwner.extend({sections: z.array(resumeSection)});
// Exposed with pending originals so the receiving agent gets precisely the contract
// enforced by archive_material, including each section variant and citation field.
export const resumeProfileInputSchema = z.toJSONSchema(ResumeProfileSchema, {io: "input"});
const storedResumeProfile = z.union([
  ResumeProfileSchema,
  resumeOwner.extend({education: z.array(evidenceQuote), experience: z.array(evidenceQuote)}),
]);
export type StoredResumeProfile = z.infer<typeof storedResumeProfile>;

export function needsResumeReview(profile: StoredResumeProfile | undefined) {
  return !profile || !("sections" in profile);
}

export function resumeProfileSections(profile: StoredResumeProfile): z.infer<typeof resumeSection>[] {
  if ("sections" in profile) return profile.sections;
  return [
    {kind: "education" as const, quotes: profile.education},
    {kind: "experience" as const, quotes: profile.experience},
  ].filter(section => section.quotes.length > 0);
}

export const ArchiveMailMaterialInput = original
  .extend({
    operation: z.literal("archive_material").describe(
      "File the original on the person's role candidate profile. The recruiter sees contacts under Contact details and other filed originals under Candidate-submitted materials.",
    ),
    resumeProfile: ResumeProfileSchema.optional(),
    reviewReceiptId: Id.optional(),
    ownerEmail: z.email(),
    ownerQuote: z
      .string()
      .min(1)
      .max(2000)
      .optional()
      .describe(
        "Exact original passage establishing ownership for a referral, including their saved email address",
      ),
    category,
    sharing: sharing.optional(),
    preferredContact: z.boolean().optional().describe("True only for a standing choice for this role; false for a purpose-limited contact."),
    channel: z.string().trim().min(1).max(80).optional().describe("For category contact only. The contact method supplied by the candidate. Omit for every other category."),
    address: z.string().trim().min(1).max(200).optional().describe("For contact only: the number, address or account as written."),
    source: z.discriminatedUnion("kind", [link, attachment, excerpt, textRange]),
    currentResume: z.literal(true).optional(),
  })
  .refine(
    (x) => !(x.preferredContact !== undefined || x.channel || x.address) || x.category === "contact",
    "Omit channel, address and preferredContact for this category, then retry filing the original with its unchanged source and owner.",
  )
  .refine(
    (x) => x.preferredContact !== false || Boolean(x.address),
    "A purpose-limited contact (preferredContact false) carries its address exactly as the original writes it.",
  )
  .refine(
    (x) => x.category !== "resume" || x.source.kind !== "text",
    "Use a text_range covering every section of an inline résumé in the original email.",
  )
  .refine(
    (x) => x.category !== "sharing_permission" || x.source.kind === "text" || x.source.kind === "text_range",
    "File the exact original statement of sharing permission",
  )
  .refine((x) => !x.sharing || x.category === "sharing_permission", "Only a sharing statement carries permission")
  .refine((x) => x.resumeProfile?.identity !== "matched" || Boolean(x.resumeProfile.ownerIdentityQuote), "A matched résumé requires its owner identity quote")
  .refine((x) => !x.resumeProfile || x.category === "resume", "Only a résumé carries profile evidence")
  .refine((x) => !x.reviewReceiptId || x.category === "resume", "Only a résumé receipt accepts a review")
  .refine((x) => !x.currentResume || x.category === "resume", "Only a résumé can be current");
export type ArchiveMailMaterial = z.infer<typeof ArchiveMailMaterialInput>;

const savedFile = z.strictObject({
  artifactId: Id,
  name: z.string(),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  target: z.union([z.strictObject({ groupId: Id }), z.strictObject({ botId: Id })]),
});
// Reconstruct the original filing independently of the schema used by an earlier review.
export function readArchiveSource(request: unknown) {
  if (!request || typeof request !== "object") return;
  const { resumeProfile: _, reviewReceiptId: __, ...source } = request as Record<string, unknown>;
  return ArchiveMailMaterialInput.safeParse(source).data;
}

export const ArchivedMailMaterialSchema = original.extend({
  resumeProfile: storedResumeProfile.optional(),
  inboxId: Id,
  candidateKey: Id,
  receivedAt: IsoDate,
  subject: z.string(),
  category,
  sharing: sharing.optional(),
  currentResume: z.boolean(),
  preferredContact: z.boolean().optional(),
  channel: z.string().optional(),
  address: z.string().optional(),
  source: z.discriminatedUnion("kind", [
    link.extend({
      driveAccess: z
        .strictObject({
          status: z.enum([
            "download_permitted",
            "metadata_visible",
            "access_denied",
            "not_found_or_private",
            "unverified",
          ]),
          checkedAt: IsoDate.optional(),
          via: z
            .enum(["connected_drive", "public_link"])
            .optional()
            .describe("connected_drive: the recruiter's connected Drive; public_link: as anyone with the link, signed out."),
          copyRemoved: z.literal(true).optional(),
          savedCopy: savedFile
            .extend({ format: z.enum(["document_export", "original_file", "original_text"]) })
            .optional(),
        })
        .optional(),
    }),
    filedText,
    attachment.extend(savedFile.shape),
  ]),
});
export type ArchivedMailMaterial = z.infer<typeof ArchivedMailMaterialSchema>;
export const ListCandidateMaterialsInput = z.strictObject({
  roleId: Id,
  candidateKeys: z
    .array(z.string().regex(/^(sourced|crm):\S+$/))
    .min(1)
    .max(10),
});
const listedMaterial = ArchivedMailMaterialSchema.extend({
  materialReceiptId: Id.optional(),
  inboxUrl: z.string().startsWith("/app?").optional(),
  source: z.discriminatedUnion("kind", [
    ...ArchivedMailMaterialSchema.shape.source.options,
    savedFile
      .pick({ name: true, mimeType: true, size: true, sha256: true })
      .extend({ kind: z.literal("removed_attachment") }),
  ]),
});
export type ListedMailMaterial = z.infer<typeof listedMaterial>;
export function hasReadableResumeSource(item: ListedMailMaterial) {
  const source = item.source;
  return item.category === "resume" && (
    source.kind === "text" || source.kind === "attachment" ||
    (source.kind === "url" && Boolean(source.driveAccess?.savedCopy))
  );
}
export const ListCandidateMaterialsOutput = z.strictObject({
  status: z.enum(["identity_unresolved", "no_archived_materials", "available", "files_removed"]),
  items: z.array(listedMaterial),
});
export type ListCandidateMaterialsResult = z.infer<typeof ListCandidateMaterialsOutput>;
export const ListRoleResumeHoldersInput = z.strictObject({ roleId: Id });
/** Candidate keys (each identity alias) whose current résumé the role holds a copy of. */
export const ListRoleResumeHoldersOutput = z.strictObject({ candidateKeys: z.array(z.string()) });

export const ListMailMaterialsTool = z.strictObject({
  operation: z.literal("list_materials"),
  candidateKeys: ListCandidateMaterialsInput.shape.candidateKeys,
});
