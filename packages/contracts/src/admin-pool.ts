import * as z from "zod";

/**
 * The internal people pool and its companies and schools, as WeKruit staff browse them in the
 * admin view. Recruiters never read these: they only see pool people a search graded for their
 * role.
 */
const PageToken = z.string().max(400);
const Query = z.string().trim().max(200);

export const AdminPoolPeopleInput = z.object({
  /** Words matched against headline, jobs, companies and schools. */
  query: Query.optional(),
  /** Only people with a job or school at this organization. */
  organizationId: z.uuid().optional(),
  pageToken: PageToken.optional(),
});
export type AdminPoolPeopleInput = z.infer<typeof AdminPoolPeopleInput>;

export const AdminPoolPersonSchema = z.object({
  id: z.uuid(),
  linkedinUrl: z.string().nullable(),
  headline: z.string().nullable(),
  /** The first current job, else the latest one. */
  job: z.object({ title: z.string().nullable(), company: z.string().nullable() }).nullable(),
  schools: z.array(z.string()),
  updatedAt: z.string(),
});
export type AdminPoolPerson = z.infer<typeof AdminPoolPersonSchema>;

export const AdminPoolPeoplePageSchema = z.object({
  people: z.array(AdminPoolPersonSchema),
  nextPageToken: PageToken.optional(),
});
export type AdminPoolPeoplePage = z.infer<typeof AdminPoolPeoplePageSchema>;

export const AdminOrganizationKind = z.enum(["company", "school"]);
export type AdminOrganizationKind = z.infer<typeof AdminOrganizationKind>;

export const AdminOrganizationsInput = z.object({
  kind: AdminOrganizationKind,
  /** Words matched against the name, industry and description. */
  query: Query.optional(),
  pageToken: PageToken.optional(),
});
export type AdminOrganizationsInput = z.infer<typeof AdminOrganizationsInput>;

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

export const AdminOrganizationsPageSchema = z.object({
  organizations: z.array(AdminOrganizationSchema),
  nextPageToken: PageToken.optional(),
});
export type AdminOrganizationsPage = z.infer<typeof AdminOrganizationsPageSchema>;
