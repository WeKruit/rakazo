import * as z from "zod";
import { Id, IsoDate } from "./ids.js";

const category = z.enum(["resume", "portfolio", "profile", "contact", "other"]);
const link = z.strictObject({ kind: z.literal("url"), url: z.httpUrl().max(8192) });
const excerpt = z.strictObject({ kind: z.literal("text"), text: z.string().min(1).max(2000) });
const attachment = z.strictObject({ kind: z.literal("attachment"), artifactId: Id });
const original = z.strictObject({ sourceId: Id, providerMessageId: Id });
export const ReadMailFilesInput = original.extend({ operation: z.literal("read_mail_files") });
export const ArchiveMailMaterialInput = original
  .extend({
    operation: z.literal("archive_material"),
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
    preferredContact: z.literal(true).optional(),
    channel: z.string().trim().min(1).max(80).optional(),
    source: z.discriminatedUnion("kind", [link, attachment, excerpt]),
    currentResume: z.literal(true).optional(),
  })
  .refine(
    (x) => !(x.preferredContact || x.channel) || x.category === "contact",
    "Contact preferences require contact material",
  )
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
export const ArchivedMailMaterialSchema = original.extend({
  inboxId: Id,
  candidateKey: Id,
  receivedAt: IsoDate,
  subject: z.string(),
  category,
  currentResume: z.boolean(),
  preferredContact: z.literal(true).optional(),
  channel: z.string().optional(),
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
          copyRemoved: z.literal(true).optional(),
          savedCopy: savedFile
            .extend({ format: z.enum(["document_export", "original_file", "original_text"]) })
            .optional(),
        })
        .optional(),
    }),
    excerpt,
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
  source: z.discriminatedUnion("kind", [
    ...ArchivedMailMaterialSchema.shape.source.options,
    savedFile
      .pick({ name: true, mimeType: true, size: true, sha256: true })
      .extend({ kind: z.literal("removed_attachment") }),
  ]),
});
export type ListedMailMaterial = z.infer<typeof listedMaterial>;
export const ListCandidateMaterialsOutput = z.strictObject({
  status: z.enum(["identity_unresolved", "no_archived_materials", "available", "files_removed"]),
  items: z.array(listedMaterial),
});
export type ListCandidateMaterialsResult = z.infer<typeof ListCandidateMaterialsOutput>;

export const ListMailMaterialsTool = z.strictObject({
  operation: z.literal("list_materials"),
  candidateKeys: ListCandidateMaterialsInput.shape.candidateKeys,
});
