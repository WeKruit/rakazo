import * as z from "zod";
import {
  ListRecruitingContactsInput,
  ListRecruitingContactsOutput,
  RecruitingContactFiltersSchema,
} from "./recruiting-contacts.js";

export const AdminOrganizationKind = z.enum(["company", "school"]);
export type AdminOrganizationKind = z.infer<typeof AdminOrganizationKind>;

/** The model may only return the same public fields as the People form. */
export const AdminPoolFilters = RecruitingContactFiltersSchema.pick({
  query: true,
  company: true,
  location: true,
  school: true,
  title: true,
  skills: true,
});
export type AdminPoolFilters = z.infer<typeof AdminPoolFilters>;

export const AdminPoolQueryInput = z.strictObject({
  message: z.string().trim().min(1).max(1500),
  filters: AdminPoolFilters,
});
export type AdminPoolQueryInput = z.infer<typeof AdminPoolQueryInput>;

export const AdminPoolQueryOutput = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("search"), filters: AdminPoolFilters }),
  z.strictObject({ kind: z.literal("unsupported") }),
]);
export type AdminPoolQueryOutput = z.infer<typeof AdminPoolQueryOutput>;

/**
 * The internal people pool and its companies and schools, as WeKruit staff browse them in the
 * admin view. Recruiters never read these: they only see pool people a search graded for their
 * role. Both lists page like the Contacts list (numbered pages: an opaque cursor, a page size and
 * the total), so the admin view shows them with the same table and pager.
 */
export const AdminPoolPeopleInput = z.object({
  /** A drill-down matches the directory's exact links, independently of free-text filters. */
  organization: z.strictObject({ kind: AdminOrganizationKind, id: z.uuid() }).optional(),
  filters: AdminPoolFilters.default({}),
  cursor: ListRecruitingContactsInput.shape.cursor,
  limit: ListRecruitingContactsInput.shape.limit,
});
export type AdminPoolPeopleInput = z.input<typeof AdminPoolPeopleInput>;

/** Pool people as Contacts rows: no account's roles, tags or outreach. */
export const AdminPoolPeopleOutput = ListRecruitingContactsOutput;

export const AdminOrganizationsInput = z.object({
  kind: AdminOrganizationKind,
  /** Words matched against the name, industry and description. */
  query: z.string().trim().max(200).optional(),
  cursor: ListRecruitingContactsInput.shape.cursor,
  limit: ListRecruitingContactsInput.shape.limit,
});
export type AdminOrganizationsInput = z.input<typeof AdminOrganizationsInput>;

export const AdminOrganizationSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  linkedinUrl: z.string().nullable(),
  industry: z.string().nullable(),
  description: z.string().nullable(),
  /** Pool people with a job (company) or a school entry (school) here. */
  people: z.number().int().nonnegative(),
});
export type AdminOrganization = z.infer<typeof AdminOrganizationSchema>;

export const AdminOrganizationsOutput = z.object({
  items: z.array(AdminOrganizationSchema),
  total: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
});
export type AdminOrganizationsOutput = z.infer<typeof AdminOrganizationsOutput>;
