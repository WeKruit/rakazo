import * as z from "zod";
import { RecruitingId } from "./recruiting-identifiers.js";

const Field = z.string().trim().min(1).max(4000).nullable();

/**
 * One account's context for a client company: the same facts as a shared company record
 * (website, LinkedIn, industry, description) in this account's words, plus how to pitch the
 * company to candidates, and whether outreach hides its name (the descriptor, such as "a fast
 * growing AI startup in SF", stands in for it). null: not known.
 */
export const RecruitingClientCompanyFieldsSchema = z.strictObject({
  website: Field,
  linkedinUrl: Field,
  industry: Field,
  description: Field,
  pitch: Field,
  hideName: z.boolean(),
  descriptor: Field,
});
export type RecruitingClientCompanyFields = z.infer<typeof RecruitingClientCompanyFieldsSchema>;

/** A change to a client company's context: only the supplied fields change; null clears one. */
export const RecruitingClientCompanyChangeSchema =
  RecruitingClientCompanyFieldsSchema.partial().refine(
    (change) => Object.keys(change).length > 0,
    "Supply at least one field",
  );

/** The page's edit of a client company's context (the section its roles are filed under). */
export const EditRecruitingClientCompanyInput = z.strictObject({
  sectionId: RecruitingId,
  change: RecruitingClientCompanyChangeSchema,
});
export type EditRecruitingClientCompanyInput = z.infer<typeof EditRecruitingClientCompanyInput>;

/** A client company's context as the page and the role agent read it. */
export const RecruitingClientCompanySchema = RecruitingClientCompanyFieldsSchema.extend({
  sectionId: RecruitingId,
  name: z.string(),
  /** The company search is still due for this company: its facts are being looked up. */
  lookingUp: z.boolean(),
  /** The shared company record with the same LinkedIn page or website, when one is known. */
  known: z
    .strictObject({
      name: z.string(),
      website: z.string().nullable(),
      linkedinUrl: z.string().nullable(),
      industry: z.string().nullable(),
      description: z.string().nullable(),
    })
    .nullable(),
  updatedAt: z.iso.datetime().nullable(),
});
export type RecruitingClientCompany = z.infer<typeof RecruitingClientCompanySchema>;
